/**
 * Agents in the chat: the agent's tool list is enforced by the executor, and
 * the chat follows the agent setting even when it changes outside the chat.
 */
import { describe, it, beforeAll, afterAll, beforeEach } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import "./vscode-mock";
import { pickModel } from "../models";

// Loaded after the vscode mock is in place (static imports would resolve first).
let ToolExecutor: typeof import("../tool-executor").ToolExecutor;
let ChatService: typeof import("../chat-service").ChatService;
let ProviderManager: typeof import("../provider-manager").ProviderManager;
beforeAll(async () => {
  ({ ProviderManager } = await import("../provider-manager"));
  ({ ToolExecutor } = await import("../tool-executor"));
  ({ ChatService } = await import("../chat-service"));
});

let workspace: string;

/** Every gated tool already allowed in config: nothing asks. */
const allowAll: import("../tool-executor").ToolGate = {
  permissions: () => ({ allowFileWrite: true, allowBash: true }),
  isLocalOnly: () => false,
  confirm: async () => "deny" as const,
};

/** The CLI's defaults, without reading the real ~/.wabisabi/config.jsonc. */
const delegateDefaults = () => ({ allowDelegate: true, maxPerMessage: 4 });

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-agents-"));
});

describe("ToolExecutor enforces the agent's tools", () => {
  const writeArgs = JSON.stringify({ filePath: "out.txt", content: "hi" });

  it("denies write to the PLAN agent and writes nothing", async () => {
    const result = await new ToolExecutor(workspace, allowAll).execute("write", writeArgs, "plan");
    assert.match(result.output, /PLAN agent cannot use "write"/);
    assert.equal(fs.existsSync(path.join(workspace, "out.txt")), false);
  });

  it("denies bash to the SEARCH agent and runs nothing", async () => {
    const marker = path.join(workspace, "ran");
    const result = await new ToolExecutor(workspace, allowAll).execute(
      "bash",
      JSON.stringify({ command: `touch ${marker}` }),
      "search",
    );
    assert.match(result.output, /SEARCH agent cannot use "bash"/);
    assert.equal(fs.existsSync(marker), false);
  });

  it("calls a made-up tool unknown, not read-only", async () => {
    const result = await new ToolExecutor(workspace, allowAll).execute("web", "{}", "build");
    assert.equal(result.output, "Unknown tool: web");
  });

  it("lets the BUILD agent write", async () => {
    await new ToolExecutor(workspace, allowAll).execute("write", writeArgs, "build");
    assert.equal(fs.readFileSync(path.join(workspace, "out.txt"), "utf-8"), "hi");
  });

  it("still lets PLAN read", async () => {
    fs.writeFileSync(path.join(workspace, "a.txt"), "hello");
    const result = await new ToolExecutor(workspace, allowAll).execute("read", JSON.stringify({ filePath: "a.txt" }), "plan");
    assert.match(result.output, /hello/);
  });
});

describe("ChatService against an OpenAI-compatible server", () => {
  let server: ReturnType<typeof Bun.serve>;
  let requests: any[] = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/v1/models") return Response.json({ data: [{ id: "m" }] });
        const body = (await req.json()) as { messages: Array<{ role: string }> };
        requests.push(body);
        const answered = body.messages.some((m: any) => m.role === "tool");
        const delta = answered
          ? { content: "done" }
          : {
              tool_calls: [{
                index: 0, id: "c1", type: "function",
                function: { name: "write", arguments: JSON.stringify({ filePath: "x.txt", content: "x" }) },
              }],
            };
        const sse = `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`;
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
  });
  afterAll(() => server.stop(true));

  const service = (config: { agent: string }, gate = allowAll) => {
    const notices: string[] = [];
    const cfg = Object.assign(config, {
      model: "m", strategy: "local", isLocalOnly: () => false, ollamaUrl: `http://localhost:${server.port}`,
      substratumEnabled: false, substratumUrl: "", temperature: 0, maxTokens: 64,
    });
    const s = new ChatService(cfg as any, workspace, {
      onToken: () => {}, onStatus: () => {}, onToolCall: () => {}, onError: () => {},
      onTrace: () => {},
      onNotice: (t) => notices.push(t),
    }, gate, delegateDefaults);
    return { s, notices };
  };

  beforeEach(() => { requests = []; });

  it("BUILD runs the tool the model calls, with a prompt that says to act", async () => {
    const { s } = service({ agent: "build" });
    await s.sendMessage("create x.txt");
    assert.equal(fs.readFileSync(path.join(workspace, "x.txt"), "utf-8"), "x");
    assert.match(requests[0].messages[0].content, /Do not ask for permission first/);
  });

  it("BUILD without allowFileWrite asks, and a denial reaches the model, not the disk", async () => {
    const asked: string[] = [];
    const denyAll: import("../tool-executor").ToolGate = {
      permissions: () => ({}),
      isLocalOnly: () => false,
      confirm: async (title: string) => { asked.push(title); return "deny" as const; },
    };
    const { s } = service({ agent: "build" }, denyAll);
    await s.sendMessage("create x.txt");
    assert.equal(fs.existsSync(path.join(workspace, "x.txt")), false);
    assert.equal(asked.length, 1);
    const toolMsg = requests[1].messages.find((m: any) => m.role === "tool");
    assert.equal(toolMsg.content, "Tool call was rejected by the user.");
  });

  it("switching agent starts a new conversation that asks again", async () => {
    const asked: string[] = [];
    const answers = ["session", "deny"] as const;
    const gate: import("../tool-executor").ToolGate = {
      permissions: () => ({}),
      isLocalOnly: () => false,
      confirm: async (title: string) => { asked.push(title); return answers[asked.length - 1] ?? "deny"; },
    };
    const config = { agent: "build" };
    const { s } = service(config, gate);
    await s.sendMessage("create x.txt");
    assert.equal(fs.existsSync(path.join(workspace, "x.txt")), true);
    fs.rmSync(path.join(workspace, "x.txt"));

    s.setAgent("plan");
    s.setAgent("build");
    config.agent = "build";
    await s.sendMessage("create x.txt");
    assert.equal(asked.length, 2);
    assert.equal(fs.existsSync(path.join(workspace, "x.txt")), false);
  });

  it("PLAN does not write even when the model calls write", async () => {
    const { s } = service({ agent: "plan" });
    await s.sendMessage("create x.txt");
    assert.equal(fs.existsSync(path.join(workspace, "x.txt")), false);
    const toolMsg = requests[1].messages.find((m: any) => m.role === "tool");
    assert.match(toolMsg.content, /PLAN agent cannot use "write"/);
  });

  it("follows a setting changed outside the chat and says it restarts", async () => {
    const config = { agent: "plan" };
    const { s, notices } = service(config);
    await s.sendMessage("first");
    assert.equal(fs.existsSync(path.join(workspace, "x.txt")), false);

    config.agent = "build"; // as the status bar command does
    requests = [];
    await s.sendMessage("create x.txt");

    assert.equal(fs.readFileSync(path.join(workspace, "x.txt"), "utf-8"), "x");
    assert.ok(requests[0].tools.some((t: any) => t.function.name === "write"));
    assert.equal(requests[0].messages.filter((m: any) => m.role === "user").length, 1);
    assert.deepEqual(notices, ["Agent is now BUILD: starting a new conversation."]);
  });
});

describe("pickModel never stands in an embedding model", () => {
  it("skips embedding models", () => {
    assert.deepEqual(pickModel("llama3.2", ["nomic-embed-text:latest", "bge-m3", "qwen2.5:7b"]), {
      model: "qwen2.5:7b",
      substituted: true,
    });
  });

  it("falls back to the first one when only embedding models are served", () => {
    assert.deepEqual(pickModel("llama3.2", ["nomic-embed-text"]), { model: "nomic-embed-text", substituted: true });
  });
});

describe("Diagnostics: the user can see what answered and why nothing ran", () => {
  let server: ReturnType<typeof Bun.serve>;
  let reply: { delta: Record<string, unknown>; finish: string } = { delta: {}, finish: "stop" };
  let modelsStatus = 200;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/v1/models") {
          return Response.json({ data: [{ id: "m" }] }, { status: modelsStatus });
        }
        const chunk = { model: "qwen-served", choices: [{ delta: reply.delta, finish_reason: reply.finish }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
  });
  afterAll(() => server.stop(true));

  const run = async (text: string) => {
    const notices: string[] = [];
    const traces: string[] = [];
    const cfg = {
      agent: "build", model: "m", strategy: "local", isLocalOnly: () => false, ollamaUrl: `http://localhost:${server.port}`,
      substratumEnabled: false, substratumUrl: "", temperature: 0, maxTokens: 64,
    };
    const s = new ChatService(cfg as any, workspace, {
      onToken: () => {}, onStatus: () => {}, onToolCall: () => {}, onError: () => {},
      onNotice: (t) => notices.push(t), onTrace: (t) => traces.push(t),
    }, undefined, delegateDefaults);
    await s.sendMessage(text);
    return { notices, traces };
  };

  it("traces the provider and the model that actually answered", async () => {
    reply = { delta: { content: "hi" }, finish: "stop" };
    const { traces, notices } = await run("hi");
    assert.match(traces[0], /^connect provider=ollama url=http:\/\/localhost:\d+ strategy=local$/);
    assert.match(traces[1], /call agent=build asked=m served=qwen-served tools=8 finish=stop tool_calls=0/);
    assert.deepEqual(notices, []);
  });

  it("says so when the model writes a tool call as text", async () => {
    reply = { delta: { content: '<tool_call>{"name":"write","arguments":{}}</tool_call>' }, finish: "stop" };
    const { notices } = await run("create x");
    assert.equal(notices.length, 1);
    assert.match(notices[0], /qwen-served\) wrote a tool call as text/);
  });

  it("says so when the answer is cut at max_tokens", async () => {
    reply = { delta: { content: "thinking..." }, finish: "length" };
    const { notices } = await run("create x");
    assert.match(notices[0], /cut at max_tokens \(64\)/);
  });

  describe("why Substratum was skipped on a cloud-first strategy", () => {
    const resolve = (substratumEnabled: boolean) => {
      const m = new ProviderManager({
        strategy: "hybrid-cloud-first", substratumEnabled,
        substratumUrl: `http://localhost:${server.port}`, isLocalOnly: () => false, ollamaUrl: `http://localhost:${server.port}`,
      } as any) as any;
      m.readAuthToken = () => ({}); // never the real ~/.wabisabi/auth.json
      return m.resolve();
    };

    it("without a login or providers.substratum.enabled", async () => {
      const p = await resolve(false);
      assert.equal(p.type, "ollama");
      assert.match(p.skipped, /no login .* providers\.substratum\.enabled is not true/);
    });

    it("when Substratum refuses us, with the HTTP status", async () => {
      modelsStatus = 401;
      try {
        // Ollama shares the fake server here, so let its own check pass.
        const m = await (async () => {
          const pm = new ProviderManager({
            strategy: "hybrid-cloud-first", substratumEnabled: true,
            substratumUrl: `http://localhost:${server.port}`, isLocalOnly: () => false, ollamaUrl: "http://localhost:1",
          } as any) as any;
          pm.readAuthToken = () => ({});
          pm.checkOllama = async () => true;
          return pm.resolve();
        })();
        assert.equal(m.type, "ollama");
        assert.match(m.skipped, /did not accept us \(\/v1\/models answered HTTP 401\)/);
      } finally {
        modelsStatus = 200;
      }
    });

    it("is not set when Substratum is used", async () => {
      const p = await resolve(true);
      assert.equal(p.type, "substratum");
      assert.equal(p.skipped, undefined);
    });
  });
});
