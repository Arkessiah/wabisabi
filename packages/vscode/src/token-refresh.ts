/**
 * Keeps the Substratum access token in auth.json fresh, the way the CLI does:
 * POST /auth/refresh { refreshToken } -> { accessToken, refreshToken }.
 *
 * The gateway rotates refresh tokens and accepts each one only once, and the
 * CLI refreshes the same file. So the file is read again right before and
 * right after a refresh: if the other side already rotated it, its token wins
 * instead of ours being reported as "already used".
 */

import { needsRefresh, readStoredAuth, writeStoredAuth, jwtExp, type StoredAuth } from "./auth-store";

export interface RefreshDeps {
  read: () => StoredAuth | null;
  write: (auth: StoredAuth) => void;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
}

const defaultDeps: RefreshDeps = {
  read: () => readStoredAuth(),
  write: (auth) => writeStoredAuth(auth),
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
};

/**
 * GitHub sign-ins refresh through GitHub, and sign-ins from Substratum's OIDC issuer (`issuer`
 * set, substratum D89) through that issuer: only the CLI does either. Sending those refresh
 * tokens to the gateway's /auth/refresh would fail and hand a token to the wrong server.
 */
function refreshable(auth: StoredAuth | null): auth is StoredAuth & { refreshToken: string } {
  return !!auth?.refreshToken && auth.provider !== "github" && !auth.issuer;
}

let inFlight: Promise<string | undefined> | null = null;
let failure: number | undefined;

/**
 * HTTP status of the last refresh when it failed (0: no answer), undefined when it
 * worked. Tells a server that cannot renew a session from a session that is over:
 * the request made with the old token gets a 401 in both cases.
 */
export function lastRefreshFailure(): number | undefined {
  return failure;
}

/**
 * The bearer token to send, refreshed first when it is about to expire or
 * when `force` is set (after a 401). Undefined when there is no stored login.
 * Concurrent callers (chat and inline completion) share one refresh.
 */
export function getFreshToken(
  substratumUrl: string,
  force = false,
  deps: RefreshDeps = defaultDeps,
): Promise<string | undefined> {
  const auth = deps.read();
  if (!auth) return Promise.resolve(undefined);
  if (!force && !needsRefresh(auth.accessToken, 300, deps.now())) return Promise.resolve(auth.accessToken);
  if (!refreshable(auth)) return Promise.resolve(auth.accessToken);

  inFlight ??= refresh(substratumUrl, auth, deps).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function refresh(
  substratumUrl: string,
  auth: StoredAuth & { refreshToken: string },
  deps: RefreshDeps,
): Promise<string | undefined> {
  let res: Response;
  try {
    res = await deps.fetch(`${substratumUrl.replace(/\/$/, "")}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ refreshToken: auth.refreshToken }),
    });
  } catch {
    failure = 0;
    // Offline: keep the current token; the request will say why it failed.
    return auth.accessToken;
  }

  failure = res.ok ? undefined : res.status;
  const latest = deps.read();
  if (!res.ok) {
    // The CLI may have rotated it meanwhile: its newer token is good.
    if (latest && latest.accessToken !== auth.accessToken) {
      failure = undefined;
      return latest.accessToken;
    }
    return auth.accessToken;
  }

  const data = (await res.json().catch(() => ({}))) as { accessToken?: unknown; refreshToken?: unknown };
  if (typeof data.accessToken !== "string" || !data.accessToken) return auth.accessToken;

  const updated: StoredAuth = {
    ...(latest ?? auth),
    accessToken: data.accessToken,
    refreshToken: typeof data.refreshToken === "string" && data.refreshToken ? data.refreshToken : auth.refreshToken,
    expiresAt: jwtExp(data.accessToken),
  };
  deps.write(updated);
  return updated.accessToken;
}
