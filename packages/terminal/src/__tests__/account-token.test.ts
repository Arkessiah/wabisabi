import { afterAll, describe, expect, test } from "bun:test";
import { checkAccountToken } from "../onboarding.js";

// Like Substratum: /v1/models answers anyone, so it must not count as proof of an account.
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/v1/models") return Response.json({ data: [] });
    const bearer = req.headers.get("authorization");
    if (pathname === "/me" && bearer === "Bearer deleted.account.jwt") return new Response(null, { status: 404 });
    const ok = pathname === "/me" ? bearer === "Bearer good.session.jwt"
      : pathname === "/v1/me/preferences" && req.headers.get("x-api-key") === "good-api-key";
    return new Response("{}", { status: ok ? 200 : 401 });
  },
});
afterAll(() => server.stop(true));
const url = `http://localhost:${server.port}`;

describe("checkAccountToken", () => {
  test("accepts only the session or key of an account", async () => {
    expect(await checkAccountToken(url, "good.session.jwt")).toBe("ok");
    expect(await checkAccountToken(url, "good-api-key")).toBe("ok");
    for (const bad of ["bad.session.jwt", "deleted.account.jwt", "anything-long-enough"]) {
      expect(await checkAccountToken(url, bad)).toBe("rejected");
    }
  });

  test("a server that does not answer, or is not Substratum, proves nothing", async () => {
    expect(await checkAccountToken("http://localhost:1", "good-api-key")).toBe("unreachable");
    expect(await checkAccountToken(`${url}/other`, "good-api-key")).not.toBe("ok");
  });
});
