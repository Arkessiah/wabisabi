/**
 * Subagents in the extension (ARK-483): the `task` tool runs core's loop with
 * read-only tools, honours allowDelegate and the per-message cap, runs in
 * parallel, keeps the model's order and never shows a subagent's text.
 */
import { describe, it, beforeAll, afterAll, beforeEach } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import "./vscode-mock";
import type { StreamResult } from "../llm-client";

let ToolExecutor: typeof import("../tool-executor").ToolExecutor;
let ChatService: typeof import("../chat-service").ChatService;
let LLMClient: typeof import("../llm-client").LLMClient;
let SubagentDelegator: typeof import("../subagents").SubagentDelegator;
let asSubagentClient: typeof import("../subagents").asSubagentClient;
let WabiSabiConfig: typeof import("../config").WabiSabiConfig;
beforeAll(async () => {
  ({ ToolExecutor } = await import("../tool-executor"));
  ({ ChatService } = await import("../chat-service"));
  ({ LLMClient } = await import("../llm-client"));
  ({ SubagentDelegator, asSubagentClient } = await import("../subagents"));
  ({ WabiSabiConfig } = await import("../config"));
});

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-subagents-"));
});

/** Write and bash already allowed in config, and any question answered yes: still nothing may write. */
const allowAll: import("../tool-executor").ToolGate = {
  permissions: () => ({ allowFileWrite: true, allowBash: true }),
  isLocalOnly: () => false,
  confirm: async () => "once" as const,
};

type Turn = Partial<StreamResult>;

/** A client that answers from a script, one turn per call. */
function scripted(turns: Turn[], seen: Array<{ tools: string[] }> = []) {
  return {
    async *streamChat(_messages: unknown, tools?: Array<{ function: { name: string } }>): AsyncGenerator<unknown, StreamResult> {
      seen.push({ tools: (tools ?? []).map((t) => t.function.name) });
      const t = turns.shift() ?? { content: "" };
      return { content: "", tool_calls: [], finish_reason: "stop", ...t } as StreamResult;
    },
  };
}

const call = (name: string, args: unknown, id = name) => ({
  id, type: "function" as const, function: { name, arguments: JSON.stringify(args) },
});

function delegator(
  opts: {
    settings?: { allowDelegate: boolean; maxPerMessage: number };
    turns?: Turn[];
    seen?: Array<{ tools: string[] }>;
    asked?: string[];
  } = {},
) {
  const gate = { ...allowAll, confirm: async (title: string) => { opts.asked?.push(title); return "once" as const; } };
  const executor = new ToolExecutor(workspace, gate);
  let clients = 0;
  const d = new SubagentDelegator({
    settings: () => opts.settings ?? { allowDelegate: true, maxPerMessage: 4 },
    makeClient: () => { clients++; return scripted(opts.turns ?? [{ content: "found it" }], opts.seen); },
    readOnlySpecs: () => executor.getToolSpecs("search"),
    executeReadOnly: (name, args) => executor.execute(name, args, "search"),
    projectRoot: workspace,
    onTrace: () => {},
  });
  return { d, clients: () => clients };
}

const task = (objective = "find the config loader", role = "search") => JSON.stringify({ role, objective });

describe("task: what a subagent may do", () => {
  it("offers the subagent only read, grep, glob and list", async () => {
    const seen: Array<{ tools: string[] }> = [];
    const { d } = delegator({ seen });
    const r = await d.run(task());
    assert.equal(r.output, "found it");
    assert.deepEqual(seen[0].tools.sort(), ["glob", "grep", "list", "read"]);
  });

  it("refuses write and bash from a subagent, even with both allowed in config, and asks nothing", async () => {
    const asked: string[] = [];
    const marker = path.join(workspace, "ran");
    const { d } = delegator({
      asked,
      turns: [
        { tool_calls: [call("write", { filePath: "x.txt", content: "x" }), call("bash", { command: `touch ${marker}` })] },
        { content: "could not write" },
      ],
    });
    const r = await d.run(task());
    assert.equal(fs.existsSync(path.join(workspace, "x.txt")), false);
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(asked, []);
    assert.match(r.title, /search/);
  });

  it("does not let a subagent delegate again", async () => {
    const seen: Array<{ tools: string[] }> = [];
    const { d, clients } = delegator({ seen, turns: [{ tool_calls: [call("task", { role: "search", objective: "x" })] }, { content: "ok" }] });
    await d.run(task());
    assert.equal(clients(), 1);
    assert.ok(!seen[0].tools.includes("task"));
  });

  it("lets a subagent read", async () => {
    fs.writeFileSync(path.join(workspace, "a.txt"), "hello");
    let toolOutput = "";
    const executor = new ToolExecutor(workspace, allowAll);
    const d = new SubagentDelegator({
      settings: () => ({ allowDelegate: true, maxPerMessage: 4 }),
      makeClient: () => ({
        async *streamChat(messages: any[]): AsyncGenerator<unknown, StreamResult> {
          const tool = messages.find((m) => m.role === "tool");
          if (tool) { toolOutput = tool.content; return { content: "read it", tool_calls: [], finish_reason: "stop" }; }
          return { content: "", tool_calls: [call("read", { filePath: "a.txt" })], finish_reason: "tool_calls" };
        },
      }),
      readOnlySpecs: () => executor.getToolSpecs("search"),
      executeReadOnly: (name, args) => executor.execute(name, args, "search"),
      projectRoot: workspace,
      onTrace: () => {},
    });
    assert.equal((await d.run(task())).output, "read it");
    assert.match(toolOutput, /hello/);
  });
});

describe("task: refused before anything runs", () => {
  it("is refused when tools.allowDelegate is false, and no subagent starts", async () => {
    const { d, clients } = delegator({ settings: { allowDelegate: false, maxPerMessage: 4 } });
    assert.equal(d.offered(), false);
    const r = await d.run(task());
    assert.match(r.output, /turned off \(tools.allowDelegate is false\)/);
    assert.equal(clients(), 0);
  });

  it("rejects a role that is not read-only, and arguments that are not JSON", async () => {
    const { d, clients } = delegator();
    assert.match((await d.run(task("x", "write"))).output, /role must be one of search, summarize, review/);
    assert.match((await d.run("{nope")).output, /invalid JSON/);
    assert.match((await d.run(JSON.stringify({ role: "search", objective: "" }))).output, /objective must be 1 to 4000/);
    assert.equal(clients(), 0);
  });

  it("starts at most maxPerMessage per message, counting calls started together, and resets per message", async () => {
    const { d, clients } = delegator({ settings: { allowDelegate: true, maxPerMessage: 2 }, turns: Array(10).fill({ content: "ok" }) });
    const results = await Promise.all([d.run(task()), d.run(task()), d.run(task())]);
    assert.equal(clients(), 2);
    assert.match(results[2].output, /limit of 2 subagents per message/);
    d.resetForMessage();
    assert.equal((await d.run(task())).output, "ok");
  });
});

describe("task: failures are failures", () => {
  it("reports a request that fails as a failed subagent, not an empty answer", async () => {
    const client = asSubagentClient({
      async *streamChat(): AsyncGenerator<unknown, StreamResult> { throw new Error("HTTP 502: bad gateway"); },
    });
    const res = await client.chatWithTools([], []);
    assert.equal(res.choices?.[0].finish_reason, "error");
    assert.equal(res.choices?.[0].message.content, "HTTP 502: bad gateway");

    const { d } = delegator({ turns: [{ finish_reason: "error", content: "" }] });
    assert.match((await d.run(task())).output, /The search subagent failed: The model did not answer/);
  });
});

describe("ChatService runs task calls in parallel, in the model's order, without showing their text", () => {
  let server: ReturnType<typeof Bun.serve>;
  let inFlight = 0;
  let maxInFlight = 0;
  let mainRequests: any[] = [];
  let subRequests: Array<{ model: string; role: string | null }> = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/v1/models") return Response.json({ data: [{ id: "m" }] });
        const body = (await req.json()) as any;
        const system: string = body.messages[0].content;
        let delta: unknown;
        if (/^You are a \w+ subagent/.test(system)) {
          subRequests.push({ model: body.model, role: req.headers.get("x-substratum-task") });
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(40);
          inFlight--;
          delta = { content: `secret answer to ${body.messages[1].content}` };
          const sse = `data: ${JSON.stringify({ model: "small", choices: [{ delta }] })}\n\ndata: [DONE]\n\n`;
          return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
        } else {
          mainRequests.push(body);
          // Delegates on a user message, sums up once the tool results are in.
          delta = body.messages.at(-1).role === "tool"
            ? { content: "summary" }
            : {
                tool_calls: [
                  { index: 0, id: "t1", type: "function", function: { name: "task", arguments: JSON.stringify({ role: "search", objective: "one" }) } },
                  { index: 1, id: "t2", type: "function", function: { name: "task", arguments: JSON.stringify({ role: "review", objective: "two" }) } },
                ],
              };
        }
        const sse = `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`;
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
  });
  afterAll(() => server.stop(true));
  beforeEach(() => { inFlight = 0; maxInFlight = 0; mainRequests = []; subRequests = []; });

  const service = (settings = { allowDelegate: true, maxPerMessage: 4 }) => {
    const tokens: string[] = [];
    const traces: string[] = [];
    const cfg = {
      agent: "plan", model: "m", strategy: "local", isLocalOnly: () => false, ollamaUrl: `http://localhost:${server.port}`,
      substratumEnabled: false, substratumUrl: "", temperature: 0, maxTokens: 64,
    };
    const s = new ChatService(cfg as any, workspace, {
      onToken: (t) => tokens.push(t), onStatus: () => {}, onToolCall: () => {}, onError: () => {},
      onNotice: () => {}, onTrace: (t) => traces.push(t),
    }, allowAll, () => settings);
    return { s, tokens, traces };
  };

  it("runs both subagents at once and hands their answers back in order", async () => {
    const { s, tokens, traces } = service();
    assert.equal(await s.sendMessage("look around"), "summary");
    assert.equal(maxInFlight, 2);
    const tools = mainRequests[1].messages.filter((m: any) => m.role === "tool");
    assert.deepEqual(tools.map((m: any) => m.tool_call_id), ["t1", "t2"]);
    assert.equal(tools[0].content, "secret answer to one");
    assert.equal(tools[1].content, "secret answer to two");
    // Not Substratum: the chat's model, and no role header.
    assert.deepEqual(subRequests, [{ model: "m", role: null }, { model: "m", role: null }]);
    assert.ok(!tokens.join("").includes("secret"));
    assert.ok(traces.some((t) => /^subagent search · small · 0 tokens · 1 step$/.test(t)));
    assert.ok(!traces.join("\n").includes("secret"));
  });

  it("does not offer task when allowDelegate is false", async () => {
    const { s } = service({ allowDelegate: false, maxPerMessage: 4 });
    await s.sendMessage("look around");
    assert.ok(!mainRequests[0].tools.some((t: any) => t.function.name === "task"));
    assert.equal(subRequests.length, 0);
    const tools = mainRequests[1].messages.filter((m: any) => m.role === "tool");
    assert.match(tools[0].content, /turned off/);
  });

  it("counts the cap per user message", async () => {
    const { s } = service({ allowDelegate: true, maxPerMessage: 1 });
    await s.sendMessage("first");
    assert.equal(subRequests.length, 1);
    await s.sendMessage("second");
    assert.equal(subRequests.length, 2);
  });
});

describe("subagent client against Substratum", () => {
  it("asks for auto with the role header, on its own client", async () => {
    let seen: { model: string; role: string | null; maxTokens: number } | null = null;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as any;
        seen = { model: body.model, role: req.headers.get("x-substratum-task"), maxTokens: body.max_tokens };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }] })}\n\ndata: [DONE]\n\n`);
      },
    });
    try {
      const s = new ChatService({ agent: "build", temperature: 0, maxTokens: 64 } as any, workspace, {
        onToken: () => {}, onStatus: () => {}, onToolCall: () => {}, onError: () => {}, onNotice: () => {}, onTrace: () => {},
      }, allowAll, () => ({ allowDelegate: true, maxPerMessage: 4 })) as any;
      const chat = new LLMClient({ baseUrl: `http://localhost:${server.port}`, model: "qwen" });
      s.client = chat;
      s.provider = { type: "substratum", baseUrl: `http://localhost:${server.port}` };
      s.providerType = "substratum";
      const gen = s.subagentClient("review").streamChat([{ role: "user", content: "hi" }]);
      while (!(await gen.next()).done) {}
      assert.deepEqual(seen, { model: "auto", role: "review", maxTokens: 4096 });
      assert.equal(chat.modelName, "qwen");
    } finally {
      server.stop(true);
    }
  });
});

describe("subagent settings come from the global config", () => {
  const settingsFrom = (content: string | null) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-home-"));
    if (content !== null) {
      fs.mkdirSync(path.join(home, ".wabisabi"));
      fs.writeFileSync(path.join(home, ".wabisabi", "config.jsonc"), content);
    }
    return new WabiSabiConfig().subagentSettings(home);
  };

  it("uses the CLI's defaults without a config", () => {
    assert.deepEqual(settingsFrom(null), { allowDelegate: true, maxPerMessage: 4 });
  });

  it("turns delegation off only with allowDelegate false", () => {
    assert.equal(settingsFrom(`{ "tools": { "allowDelegate": false } }`).allowDelegate, false);
    assert.equal(settingsFrom(`{ "tools": { "allowDelegate": "no" } }`).allowDelegate, true);
  });

  it("takes maxSubagentsPerMessage 0–16 and ignores anything else", () => {
    assert.equal(settingsFrom(`{ "maxSubagentsPerMessage": 0 }`).maxPerMessage, 0);
    assert.equal(settingsFrom(`// comment\n{ "maxSubagentsPerMessage": 16 }`).maxPerMessage, 16);
    assert.equal(settingsFrom(`{ "maxSubagentsPerMessage": 99 }`).maxPerMessage, 4);
    assert.equal(settingsFrom(`{ "maxSubagentsPerMessage": 2.5 }`).maxPerMessage, 4);
  });
});
