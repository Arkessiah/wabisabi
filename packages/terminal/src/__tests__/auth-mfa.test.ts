import { describe, test, expect, afterEach, spyOn } from "bun:test";
import { completeMfa, mfaAnswerFor, looksLikeRecoveryCode } from "../auth/index.js";

// Second factor at CLI sign-in (substratum D84): the half-token is only used
// against /auth/mfa/*, and the session comes from /auth/mfa/verify.

const login = { token: "half.token.x", mfaRequired: true, mfaMethods: ["totp", "email"], emailCodesAvailable: true };

let fetchSpy: ReturnType<typeof spyOn> | null = null;
afterEach(() => fetchSpy?.mockRestore());

function mockFetch(handler: (url: string, init: RequestInit) => Response) {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) =>
    handler(String(url), init)) as any);
}

describe("completeMfa", () => {
  test("exchanges the half-token and an app code for a session", async () => {
    const calls: Array<{ url: string; auth: string | null; body: any }> = [];
    mockFetch((url, init) => {
      calls.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return Response.json({ success: true, accessToken: "full", refreshToken: "refresh" });
    });
    const out = await completeMfa("http://gw", login, async (c) => {
      expect(c.methods).toEqual(["totp", "email"]);
      return { method: "totp", code: "123456" };
    });
    expect(out).toEqual({ token: "full", refreshToken: "refresh" });
    expect(calls).toEqual([{ url: "http://gw/auth/mfa/verify", auth: "Bearer half.token.x", body: { method: "totp", code: "123456" } }]);
  });

  test("e-mail: asks the server to send the code first", async () => {
    const urls: string[] = [];
    mockFetch((url) => {
      urls.push(url);
      return url.endsWith("/send") ? Response.json({ success: true }) : Response.json({ accessToken: "full" });
    });
    await completeMfa("http://gw", login, async (c) => {
      expect(await c.sendEmailCode()).toBe(true);
      return { method: "email", code: "654321" };
    });
    expect(urls).toEqual(["http://gw/auth/mfa/send", "http://gw/auth/mfa/verify"]);
  });

  test("a wrong code or a cancelled prompt gives no session", async () => {
    mockFetch(() => new Response("{}", { status: 401 }));
    expect(await completeMfa("http://gw", login, async () => ({ method: "totp", code: "000000" }))).toBeNull();
    expect(await completeMfa("http://gw", login, async () => null)).toBeNull();
  });
});


describe("recovery codes at the prompt", () => {
  test("a typed recovery code is sent as such, a 6-digit code as the chosen factor", () => {
    expect(looksLikeRecoveryCode("abcd-efgh-jkmn-pq23")).toBe(true);
    expect(looksLikeRecoveryCode("123456")).toBe(false);
    expect(mfaAnswerFor("totp", " ABCD-EFGH-JKMN-PQ23 ")).toEqual({ method: "recovery", code: "ABCD-EFGH-JKMN-PQ23" });
    expect(mfaAnswerFor("email", "123456")).toEqual({ method: "email", code: "123456" });
    expect(mfaAnswerFor("totp", "   ")).toBeNull();
  });
});
