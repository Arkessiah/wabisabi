/**
 * Sign-in through Substratum's OIDC issuer (Ory Hydra, substratum D89) from a terminal.
 *
 * Device authorization grant, RFC 8628: ask the issuer for a code, show it, poll the token
 * endpoint until the person approves it in a browser. Bodies are form-encoded, as the RFC says.
 * Endpoints come from the issuer's discovery document, never from hard-coded paths.
 *
 * Settings (environment):
 *   SUBSTRATUM_OIDC_ISSUER    issuer URL, e.g. https://id.example.com (required for --device)
 *   SUBSTRATUM_OIDC_AUDIENCE  audience the gateway requires in its tokens (default substratum-api)
 *   WABISABI_CLIENT_ID        OAuth client registered in the issuer (default wabisabi-cli)
 */

export interface OidcSettings {
  issuer: string;
  clientId: string;
  audience: string;
  scope: string;
}

export interface OidcEndpoints {
  issuer: string;
  deviceAuthorization: string;
  token: string;
}

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
}

export interface OidcTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
}

export class OidcError extends Error {}

const DEFAULT_AUDIENCE = "substratum-api";
const DEFAULT_CLIENT = "wabisabi-cli";
const SCOPE = "openid offline_access email";

const trimSlash = (u: string) => u.replace(/\/+$/, "");

/** Settings from the environment; null when no issuer is configured. */
export function oidcSettings(env: Record<string, string | undefined> = process["env"]): OidcSettings | null {
  const issuer = env["SUBSTRATUM_OIDC_ISSUER"];
  if (!issuer) return null;
  return {
    issuer: trimSlash(issuer),
    clientId: env["WABISABI_CLIENT_ID"] || DEFAULT_CLIENT,
    audience: env["SUBSTRATUM_OIDC_AUDIENCE"] || DEFAULT_AUDIENCE,
    scope: SCOPE,
  };
}

/** Tokens only travel over HTTPS; plain HTTP is allowed for a local issuer during development. */
function assertSafeUrl(url: string): void {
  const u = new URL(url);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new OidcError(`Refusing a non-HTTPS sign-in endpoint: ${u.origin}`);
  }
}

const discoveryCache = new Map<string, OidcEndpoints>();

/** Reads the issuer's discovery document and checks it really is that issuer. */
export async function discover(issuer: string): Promise<OidcEndpoints> {
  const iss = trimSlash(issuer);
  const cached = discoveryCache.get(iss);
  if (cached) return cached;
  assertSafeUrl(iss);
  const res = await fetch(`${iss}/.well-known/openid-configuration`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new OidcError(`The sign-in server answered ${res.status}`);
  const doc = (await res.json()) as Record<string, unknown>;
  // OIDC Discovery §4.3: the document must name the issuer we asked for.
  if (typeof doc.issuer !== "string" || trimSlash(doc.issuer) !== iss) {
    throw new OidcError("The sign-in server's discovery document names a different issuer");
  }
  if (typeof doc.device_authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string") {
    throw new OidcError("The sign-in server does not offer the device flow");
  }
  assertSafeUrl(doc.device_authorization_endpoint);
  assertSafeUrl(doc.token_endpoint);
  const endpoints = { issuer: iss, deviceAuthorization: doc.device_authorization_endpoint, token: doc.token_endpoint };
  discoveryCache.set(iss, endpoints);
  return endpoints;
}

const formPost = (url: string, body: Record<string, string>) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(body).toString(),
  });

/** Step 1: ask for a device code and the code the person types in the browser. */
export async function startDeviceAuthorization(ep: OidcEndpoints, s: OidcSettings): Promise<DeviceStart> {
  const res = await formPost(ep.deviceAuthorization, { client_id: s.clientId, scope: s.scope, audience: s.audience });
  const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof raw.device_code !== "string" || typeof raw.user_code !== "string" || typeof raw.verification_uri !== "string") {
    throw new OidcError(typeof raw.error_description === "string" ? raw.error_description : `The sign-in server answered ${res.status}`);
  }
  return {
    deviceCode: raw.device_code,
    userCode: raw.user_code,
    verificationUri: raw.verification_uri,
    verificationUriComplete: typeof raw.verification_uri_complete === "string" ? raw.verification_uri_complete : undefined,
    expiresIn: typeof raw.expires_in === "number" ? raw.expires_in : 600,
    interval: typeof raw.interval === "number" && raw.interval > 0 ? raw.interval : 5,
  };
}

export interface PollClock {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}
const realClock: PollClock = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now() };

/**
 * Step 2: poll until the person approves (tokens), refuses or the code expires (OidcError).
 * RFC 8628 §3.5: pending and slow_down come back as HTTP 400 with an `error` field.
 */
export async function pollDeviceToken(ep: OidcEndpoints, s: OidcSettings, d: DeviceStart, clock: PollClock = realClock): Promise<OidcTokens> {
  let interval = d.interval;
  const deadline = clock.now() + d.expiresIn * 1000;
  while (clock.now() < deadline) {
    await clock.sleep(interval * 1000);
    let res: Response;
    try {
      res = await formPost(ep.token, {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: d.deviceCode,
        client_id: s.clientId,
      });
    } catch {
      continue; // network hiccup: keep polling until the code expires
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof data.access_token === "string") {
      return {
        accessToken: data.access_token,
        refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
        idToken: typeof data.id_token === "string" ? data.id_token : undefined,
      };
    }
    if (data.error === "authorization_pending") continue;
    if (data.error === "slow_down") { interval += 5; continue; }
    if (data.error === "access_denied") throw new OidcError("Sign-in was refused in the browser");
    if (data.error === "expired_token") break;
    throw new OidcError(typeof data.error_description === "string" ? data.error_description : `Sign-in failed (${String(data.error ?? res.status)})`);
  }
  throw new OidcError("The code expired before it was approved");
}

/** Refresh grant at the issuer. Returns null when the issuer refuses (sign in again). */
export async function refreshAtIssuer(issuer: string, clientId: string, refreshToken: string): Promise<OidcTokens | null> {
  const ep = await discover(issuer);
  const res = await formPost(ep.token, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof data.access_token !== "string") return null;
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    idToken: typeof data.id_token === "string" ? data.id_token : undefined,
  };
}
