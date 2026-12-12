/**
 * How the extension checks a Substratum login, and what it does when the
 * configured model is not on the server.
 */

import { describe, it, beforeAll, afterAll } from "bun:test";
import * as assert from "node:assert/strict";
import * as http from "http";

// chat-service reaches `vscode` through tool-executor; these tests never touch it.
import "./vscode-mock";

// Loaded after the mock above is in place.
let ProviderManager: typeof import("../provider-manager").ProviderManager;
let ChatService: typeof import("../chat-service").ChatService;
beforeAll(async () => {
  ({ ProviderManager } = await import("../provider-manager"));
  ({ ChatService } = await import("../chat-service"));
});

function jwt(expSeconds: number): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ exp: expSeconds })}.sig`;
}

describe("ProviderManager.checkSubstratum", () => {
  let server: http.Server;
  let url = "";
  const hits: string[] = [];

  beforeAll(async () => {
    // /me knows only JWTs (here: none valid); /v1/models takes the pasted key.
    server = http.createServer((req, res) => {
      hits.push(`${req.url} ${req.headers.authorization ?? ""}`);
      const ok = req.url === "/v1/models" && req.headers.authorization === "Bearer sk-pasted-key";
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ok ? { data: [] } : { error: "Invalid token" }));
    });
    await new Promise<void>((r) => server.listen(0, "localhost", r));
    url = `http://localhost:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => server.close());

  const manager = () => new ProviderManager({ substratumUrl: url } as any) as any;

  it("checks a pasted API key against /v1/models, not /me", async () => {
    hits.length = 0;
    assert.equal(await manager().checkSubstratum({ bearerToken: "sk-pasted-key" }), true);
    assert.deepEqual(hits, ["/v1/models Bearer sk-pasted-key"]);
  });

  it("checks a login (JWT) against /me, so a dead one fails here", async () => {
    hits.length = 0;
    assert.equal(await manager().checkSubstratum({ bearerToken: jwt(Math.floor(Date.now() / 1000) + 3600) }), false);
    assert.ok(hits.length > 0 && hits.every((h) => h.startsWith("/me ")), hits.join(" | "));
  });
});

describe("ChatService model choice", () => {
  const service = (configured: string, providerType: "ollama" | "substratum", available: string[]) => {
    const statuses: string[] = [];
    const s = new ChatService({ model: configured, agent: "build" } as any, "/tmp", {
      onToken: () => {},
      onStatus: (t: string) => statuses.push(t),
      onToolCall: () => {},
      onError: () => {},
      onTrace: () => {},
      onNotice: (t: string) => statuses.push(t),
    }) as any;
    s.providerType = providerType;
    s.availableModels = available;
    return { s, statuses };
  };
  const client = (model: string) => {
    let current = model;
    return { get modelName() { return current; }, setModel: (m: string) => (current = m) };
  };

  it('takes "auto" on Substratum, where it is not listed', () => {
    const { s } = service("auto", "substratum", ["qwen3:32b"]);
    const c = client("auto");
    s.applyModel(c);
    assert.equal(c.modelName, "auto");
  });

  it("uses a served model on a local Ollama and says so", () => {
    const { s, statuses } = service("llama3.2", "ollama", ["qwen2.5:7b"]);
    const c = client("llama3.2");
    s.applyModel(c);
    assert.equal(c.modelName, "qwen2.5:7b");
    assert.match(statuses[0], /not available here; using "qwen2.5:7b"/);
  });

  it("does not pick a model on its own on Substratum, where some may be paid", () => {
    const { s } = service("llama3.2", "substratum", ["qwen2.5:7b", "gpt-6-luna"]);
    const c = client("llama3.2");
    assert.throws(() => s.applyModel(c), /Switch Model.*qwen2.5:7b, gpt-6-luna/);
    assert.equal(c.modelName, "llama3.2");
  });

  it("keeps a configured model the server has", () => {
    const { s, statuses } = service("qwen2.5:7b", "substratum", ["gpt-6-luna", "qwen2.5:7b"]);
    const c = client("qwen2.5:7b");
    s.applyModel(c);
    assert.equal(c.modelName, "qwen2.5:7b");
    assert.equal(statuses.length, 0);
  });
});
