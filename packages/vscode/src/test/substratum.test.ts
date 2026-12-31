/**
 * What the extension needs to keep working against a Substratum gateway:
 * picking a model the server has, refreshing the login, and retrying once
 * after a 401.
 */

import { describe, it, beforeAll, afterAll } from "bun:test";
import * as assert from "node:assert/strict";
import * as http from "http";
import { pickModel } from "../models";
import { needsRefresh, jwtExp, type StoredAuth } from "../auth-store";
import { getFreshToken, lastRefreshFailure, type RefreshDeps } from "../token-refresh";
import { LLMClient } from "../llm-client";

/** An unsigned JWT with the given exp: only its claims are read here. */
function jwt(expSeconds: number, tag = "x"): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ exp: expSeconds, tag })}.sig`;
}

const NOW = 1_800_000_000_000;
const nowS = NOW / 1000;

describe("pickModel", () => {
  it("keeps the configured model when the provider has it", () => {
    assert.deepEqual(pickModel("qwen2.5:7b", ["llama3.2:latest", "qwen2.5:7b"]), { model: "qwen2.5:7b", substituted: false });
  });

  it("treats a bare name and :latest as the same model", () => {
    assert.deepEqual(pickModel("llama3.2", ["llama3.2:latest"]), { model: "llama3.2:latest", substituted: false });
  });

  it("falls back to a served model when the configured one is missing", () => {
    assert.deepEqual(pickModel("llama3.2", ["qwen2.5:7b"]), { model: "qwen2.5:7b", substituted: true });
  });

  it("keeps the configured model when the provider lists nothing", () => {
    assert.deepEqual(pickModel("llama3.2", []), { model: "llama3.2", substituted: false });
  });
});

describe("token expiry", () => {
  it("reads exp from a JWT and nothing from an opaque key", () => {
    assert.equal(jwtExp(jwt(nowS + 60)), nowS + 60);
    assert.equal(jwtExp("sk-opaque-key"), undefined);
  });

  it("asks for a refresh 5 minutes before expiry, never for opaque keys", () => {
    assert.equal(needsRefresh(jwt(nowS + 3600), 300, NOW), false);
    assert.equal(needsRefresh(jwt(nowS + 200), 300, NOW), true);
    assert.equal(needsRefresh(jwt(nowS - 10), 300, NOW), true);
    assert.equal(needsRefresh("sk-opaque-key", 300, NOW), false);
  });
});

/** In-memory auth.json plus a scripted /auth/refresh. */
function fakeDeps(initial: StoredAuth | null, respond: (body: any) => Response | Promise<Response>) {
  const state = { file: initial, calls: [] as any[], writes: 0 };
  const deps: RefreshDeps = {
    read: () => (state.file ? { ...state.file } : null),
    write: (a) => {
      state.file = { ...a };
      state.writes++;
    },
    fetch: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      state.calls.push({ url, body });
      return respond(body);
    }) as RefreshDeps["fetch"],
    now: () => NOW,
  };
  return { state, deps };
}

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("getFreshToken", () => {
  it("returns undefined without a stored login", async () => {
    const { deps } = fakeDeps(null, () => json(500, {}));
    assert.equal(await getFreshToken("http://gw", false, deps), undefined);
  });

  it("does not call the server while the token is still good", async () => {
    const token = jwt(nowS + 3600);
    const { state, deps } = fakeDeps({ provider: "substratum", accessToken: token, refreshToken: "r1" }, () => json(500, {}));
    assert.equal(await getFreshToken("http://gw", false, deps), token);
    assert.equal(state.calls.length, 0);
  });

  it("refreshes near expiry, stores the rotated pair and keeps the CLI's fields", async () => {
    const fresh = jwt(nowS + 7 * 86400, "new");
    const { state, deps } = fakeDeps(
      { provider: "substratum", accessToken: jwt(nowS + 60), refreshToken: "r1", email: "a@b.c", cliOnly: 42 },
      () => json(200, { accessToken: fresh, refreshToken: "r2" }),
    );
    assert.equal(await getFreshToken("http://gw/", false, deps), fresh);
    assert.deepEqual(state.calls, [{ url: "http://gw/auth/refresh", body: { refreshToken: "r1" } }]);
    assert.equal(state.file?.accessToken, fresh);
    assert.equal(state.file?.refreshToken, "r2");
    assert.equal(state.file?.expiresAt, nowS + 7 * 86400);
    assert.equal(state.file?.email, "a@b.c");
    assert.equal(state.file?.cliOnly, 42);
  });

  it("refreshes a good token when forced (after a 401)", async () => {
    const fresh = jwt(nowS + 86400, "forced");
    const { state, deps } = fakeDeps(
      { provider: "substratum", accessToken: jwt(nowS + 3600), refreshToken: "r1" },
      () => json(200, { accessToken: fresh, refreshToken: "r2" }),
    );
    assert.equal(await getFreshToken("http://gw", true, deps), fresh);
    assert.equal(state.calls.length, 1);
  });

  it("uses the CLI's token when the CLI already rotated the refresh token", async () => {
    const mine = jwt(nowS + 60, "mine");
    const cli = jwt(nowS + 86400, "cli");
    const { state, deps } = fakeDeps({ provider: "substratum", accessToken: mine, refreshToken: "r1" }, () => {
      // The CLI wrote its refresh while ours was in flight.
      state.file = { provider: "substratum", accessToken: cli, refreshToken: "r9" };
      return json(401, { error: "Refresh token has already been used." });
    });
    assert.equal(await getFreshToken("http://gw", false, deps), cli);
    assert.equal(state.writes, 0);
  });

  it("keeps the current token when the server cannot be reached", async () => {
    const old = jwt(nowS + 60);
    const { deps } = fakeDeps({ provider: "substratum", accessToken: old, refreshToken: "r1" }, () => {
      throw new TypeError("fetch failed");
    });
    assert.equal(await getFreshToken("http://gw", false, deps), old);
  });

  it("remembers why the last refresh failed, until one works", async () => {
    const login = { provider: "substratum", accessToken: jwt(nowS + 60), refreshToken: "r1" };
    const refreshWith = (respond: () => Response) => getFreshToken("http://gw", true, fakeDeps(login, respond).deps);
    await refreshWith(() => json(500, {}));
    assert.equal(lastRefreshFailure(), 500);
    await refreshWith(() => {
      throw new TypeError("fetch failed");
    });
    assert.equal(lastRefreshFailure(), 0);
    await refreshWith(() => json(200, { accessToken: jwt(nowS + 86400), refreshToken: "r2" }));
    assert.equal(lastRefreshFailure(), undefined);
  });

  it("leaves GitHub logins to the CLI", async () => {
    const old = jwt(nowS + 60);
    const { state, deps } = fakeDeps({ provider: "github", accessToken: old, refreshToken: "gh" }, () => json(500, {}));
    assert.equal(await getFreshToken("http://gw", false, deps), old);
    assert.equal(state.calls.length, 0);
  });

  it("shares one refresh between concurrent callers", async () => {
    const fresh = jwt(nowS + 86400, "shared");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { state, deps } = fakeDeps({ provider: "substratum", accessToken: jwt(nowS + 60), refreshToken: "r1" }, async () => {
      await gate;
      return json(200, { accessToken: fresh, refreshToken: "r2" });
    });
    const both = Promise.all([getFreshToken("http://gw", false, deps), getFreshToken("http://gw", false, deps)]);
    release();
    assert.deepEqual(await both, [fresh, fresh]);
    assert.equal(state.calls.length, 1);
  });
});

describe("LLMClient against an authenticated server", () => {
  let server: http.Server;
  let base = "";
  const seen: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const auth = req.headers.authorization ?? "";
      seen.push(`${req.method} ${req.url} ${auth}`);
      if (auth !== "Bearer good") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid token" }));
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen2.5:7b" }, { id: "llama3.2:latest" }, { nope: 1 }] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "localhost", r));
    base = `http://localhost:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => server.close());

  it("refreshes once and repeats the request after a 401", async () => {
    seen.length = 0;
    const forced: boolean[] = [];
    const client = new LLMClient({
      baseUrl: base,
      model: "qwen2.5:7b",
      tokenProvider: async (force) => {
        forced.push(force);
        return force ? "good" : "expired";
      },
    });
    const res = await client.chat([{ role: "user", content: "ping" }]);
    assert.equal(res.content, "pong");
    assert.deepEqual(forced, [false, true]);
    assert.equal(seen.length, 2);
  });

  it("does not loop when the refreshed token is refused too", async () => {
    seen.length = 0;
    const client = new LLMClient({ baseUrl: base, model: "m", tokenProvider: async () => "still-bad" });
    await assert.rejects(client.chat([{ role: "user", content: "ping" }]), /HTTP 401/);
    assert.equal(seen.length, 2);
  });

  it("lists the served models and skips malformed entries", async () => {
    const client = new LLMClient({ baseUrl: base, model: "m", bearerToken: "good" });
    assert.deepEqual(await client.listModels(), ["qwen2.5:7b", "llama3.2:latest"]);
  });

  it("lists nothing when the server refuses or is down", async () => {
    assert.deepEqual(await new LLMClient({ baseUrl: base, model: "m", bearerToken: "bad" }).listModels(), []);
    assert.deepEqual(await new LLMClient({ baseUrl: "http://localhost:1", model: "m" }).listModels(1000), []);
  });
});
