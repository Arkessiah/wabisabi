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

  const manager = (token?: string) => new ProviderManager({ substratumUrl: url } as any, async () => token) as any;

  it("checks a pasted API key against /v1/models, not /me", async () => {
    hits.length = 0;
    assert.equal(await manager().checkSubstratum({ bearerToken: "sk-pasted-key" }), true);
    assert.deepEqual(hits, ["/v1/models Bearer sk-pasted-key"]);
  });

  it("checks a login (JWT) against /me, so a dead one fails here", async () => {
    hits.length = 0;
    const token = jwt(Math.floor(Date.now() / 1000) + 3600);
    assert.equal(await manager(token).checkSubstratum({ bearerToken: token }), false);
    // Once, and once more after asking for a refreshed token.
    assert.deepEqual(hits, [`/me Bearer ${token}`, `/me Bearer ${token}`]);
  });

  describe("the problem it reports", () => {
    const token = jwt(Math.floor(Date.now() / 1000) + 3600);
    const problem = async (auth: object, renewal?: number, substratumUrl = url) => {
      const config = {
        strategy: "cloud", isLocalOnly: () => false, substratumEnabled: true, substratumUrl, ollamaUrl: "http://localhost:1",
      };
      const m = new ProviderManager(config as any, async () => token, () => renewal) as any;
      m.readAuthToken = () => auth; // never the real session
      return m.resolve().then(() => assert.fail("resolved"), (e: any) => e.problem);
    };

    it("is a rejected session when the server refuses to renew it", async () => {
      assert.equal((await problem({ bearerToken: token }, 401)).kind, "rejected");
      assert.equal((await problem({ bearerToken: token })).kind, "rejected");
    });

    it("is the server's when it fails to renew the session", async () => {
      const p = await problem({ bearerToken: token }, 500);
      assert.equal(p.kind, "server-error");
      assert.match(p.detail, /\/auth\/refresh answered HTTP 500/);
      assert.equal((await problem({ bearerToken: token }, 0)).kind, "unreachable");
    });

    it("tells no login from no server", async () => {
      assert.equal((await problem({})).kind, "signed-out");
      assert.equal((await problem({ bearerToken: token }, undefined, "http://localhost:1")).kind, "unreachable");
    });
  });
});

describe("ChatService model choice", () => {
  const service = (configured: string, providerType: "ollama" | "substratum", available: string[], localModel = "") => {
    const statuses: string[] = [];
    const s = new ChatService({ model: configured, localModel, agent: "build" } as any, "/tmp", {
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

  it("asks for the list again when the picked model is newer than the connection", async () => {
    const { s } = service("new:4b", "substratum", ["old:1b"]);
    const served = ["old:1b", "new:4b"];
    s.client = {
      ...client("old:1b"),
      setModel(m: string) { this.modelName = m; },
      checkHealth: async () => true,
      fetchModels: async () => served,
    };
    assert.equal((await s.ensureClient()).modelName, "new:4b");
    // Still missing after asking: the usual error, not a silent stand-in.
    s.config.model = "missing";
    await assert.rejects(s.ensureClient(), /"missing" is not available on this server/);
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

  it("uses the local model on Ollama, not the cloud one", () => {
    const { s, statuses } = service("qwen3.8:27b", "ollama", ["qwen2.5:7b", "qwen3-coder:30b"], "qwen3-coder:30b");
    const c = client("qwen3.8:27b");
    s.applyModel(c);
    assert.equal(c.modelName, "qwen3-coder:30b");
    assert.equal(statuses.length, 0);
  });

  it("ignores the local model on Substratum", () => {
    const { s } = service("qwen3.8:27b", "substratum", ["qwen3.8:27b"], "qwen3-coder:30b");
    const c = client("qwen3.8:27b");
    s.applyModel(c);
    assert.equal(c.modelName, "qwen3.8:27b");
  });

  it("keeps a configured model the server has", () => {
    const { s, statuses } = service("qwen2.5:7b", "substratum", ["gpt-6-luna", "qwen2.5:7b"]);
    const c = client("qwen2.5:7b");
    s.applyModel(c);
    assert.equal(c.modelName, "qwen2.5:7b");
    assert.equal(statuses.length, 0);
  });
});

describe("ProviderManager.resolve, cloud first", () => {
  it("says that both are down instead of falling through to Substratum", async () => {
    // Nothing listens on port 1: neither Substratum nor Ollama answers.
    const manager = new ProviderManager({
      strategy: "hybrid-cloud-first",
      substratumEnabled: true,
      substratumUrl: "http://127.0.0.1:1",
      isLocalOnly: () => false, ollamaUrl: "http://127.0.0.1:1",
    } as any) as any;
    manager.readAuthToken = () => ({});
    await assert.rejects(manager.resolve(), /Neither provider is available.*Ollama is not running at http:\/\/127\.0\.0\.1:1/);
  });
});
