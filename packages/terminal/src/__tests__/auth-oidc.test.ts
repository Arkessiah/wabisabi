import { describe, test, expect, afterEach, spyOn } from "bun:test";
import { OidcError, discover, oidcSettings, pollDeviceToken, refreshAtIssuer, startDeviceAuthorization } from "../auth/oidc.js";

// Device sign-in at Substratum's OIDC issuer (Hydra, substratum D89): RFC 8628 with form bodies,
// endpoints from discovery, refresh at the issuer.

let fetchSpy: ReturnType<typeof spyOn> | null = null;
afterEach(() => fetchSpy?.mockRestore());

type Call = { url: string; method: string; type: string | null; body: string };
function mockFetch(handler: (url: string, init: RequestInit) => Response): Call[] {
  const calls: Call[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", type: new Headers(init.headers).get("content-type"), body: String(init.body ?? "") });
    return handler(String(url), init);
  }) as any);
  return calls;
}

const discovery = (issuer: string) => ({
  issuer,
  device_authorization_endpoint: `${issuer}/oauth2/device/auth`,
  token_endpoint: `${issuer}/oauth2/token`,
});
const settings = (issuer: string) => ({ issuer, clientId: "wabisabi-cli", audience: "substratum-api", scope: "openid offline_access email" });
const fakeClock = () => {
  let t = 0;
  const slept: number[] = [];
  return { slept, clock: { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; } } };
};

describe("settings", () => {
  test("no issuer, no OIDC; defaults for client and audience", () => {
    expect(oidcSettings({})).toBeNull();
    expect(oidcSettings({ SUBSTRATUM_OIDC_ISSUER: "https://id.example.com/" })).toEqual(settings("https://id.example.com"));
  });
});

describe("discover", () => {
  test("reads the endpoints of the issuer it was asked for", async () => {
    mockFetch(() => Response.json(discovery("https://id.ok.example")));
    expect(await discover("https://id.ok.example")).toEqual({
      issuer: "https://id.ok.example",
      deviceAuthorization: "https://id.ok.example/oauth2/device/auth",
      token: "https://id.ok.example/oauth2/token",
    });
  });

  test("refuses a document that names another issuer", async () => {
    mockFetch(() => Response.json(discovery("https://evil.example")));
    await expect(discover("https://id.mismatch.example")).rejects.toBeInstanceOf(OidcError);
  });

  test("refuses plain HTTP except on localhost", async () => {
    mockFetch(() => Response.json(discovery("http://id.plain.example")));
    await expect(discover("http://id.plain.example")).rejects.toThrow(/non-HTTPS/);
    mockFetch(() => Response.json(discovery("http://localhost:4444")));
    expect((await discover("http://localhost:4444")).token).toBe("http://localhost:4444/oauth2/token");
  });
});

describe("device flow", () => {
  const ep = { issuer: "https://id.example.com", deviceAuthorization: "https://id.example.com/oauth2/device/auth", token: "https://id.example.com/oauth2/token" };

  test("asks for a code with a form body: client, scopes and the gateway audience", async () => {
    const calls = mockFetch(() => Response.json({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: "https://id.example.com/verify", verification_uri_complete: "https://id.example.com/verify?user_code=ABCD-EFGH", expires_in: 600, interval: 5 }));
    const d = await startDeviceAuthorization(ep, settings(ep.issuer));
    expect(d).toMatchObject({ deviceCode: "dc", userCode: "ABCD-EFGH", interval: 5 });
    expect(calls[0].type).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ client_id: "wabisabi-cli", scope: "openid offline_access email", audience: "substratum-api" });
  });

  test("keeps polling on pending (HTTP 400), slows down when told, returns the tokens", async () => {
    const answers = [
      new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }),
      new Response(JSON.stringify({ error: "slow_down" }), { status: 400 }),
      Response.json({ access_token: "a.b.c", refresh_token: "r1", id_token: "i.d.t" }),
    ];
    const calls = mockFetch(() => answers.shift()!);
    const { slept, clock } = fakeClock();
    const tokens = await pollDeviceToken(ep, settings(ep.issuer), { deviceCode: "dc", userCode: "X", verificationUri: "u", expiresIn: 600, interval: 5 }, clock);
    expect(tokens).toEqual({ accessToken: "a.b.c", refreshToken: "r1", idToken: "i.d.t" });
    expect(slept).toEqual([5000, 5000, 10000]);
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "dc", client_id: "wabisabi-cli",
    });
  });

  test("stops when the person refuses or the code expires", async () => {
    mockFetch(() => new Response(JSON.stringify({ error: "access_denied" }), { status: 400 }));
    await expect(pollDeviceToken(ep, settings(ep.issuer), { deviceCode: "dc", userCode: "X", verificationUri: "u", expiresIn: 600, interval: 5 }, fakeClock().clock)).rejects.toThrow(/refused/);
    mockFetch(() => new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }));
    await expect(pollDeviceToken(ep, settings(ep.issuer), { deviceCode: "dc", userCode: "X", verificationUri: "u", expiresIn: 12, interval: 5 }, fakeClock().clock)).rejects.toThrow(/expired/);
  });
});

describe("refresh", () => {
  test("refresh grant at the issuer's token endpoint, form body", async () => {
    const calls = mockFetch((url) => url.endsWith("openid-configuration") ? Response.json(discovery("https://id.refresh.example")) : Response.json({ access_token: "new", refresh_token: "r2" }));
    expect(await refreshAtIssuer("https://id.refresh.example", "wabisabi-cli", "r1")).toEqual({ accessToken: "new", refreshToken: "r2", idToken: undefined });
    const tokenCall = calls.find((c) => c.url.endsWith("/oauth2/token"))!;
    expect(Object.fromEntries(new URLSearchParams(tokenCall.body))).toEqual({ grant_type: "refresh_token", refresh_token: "r1", client_id: "wabisabi-cli" });
  });

  test("a refused refresh gives null (sign in again)", async () => {
    mockFetch((url) => url.endsWith("openid-configuration") ? Response.json(discovery("https://id.refused.example")) : new Response("{}", { status: 400 }));
    expect(await refreshAtIssuer("https://id.refused.example", "wabisabi-cli", "used")).toBeNull();
  });
});
