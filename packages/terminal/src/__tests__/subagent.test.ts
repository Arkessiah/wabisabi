/**
 * Subagents (ARK-483): the read-only loop, its budget and failures, and the
 * `task` tool around it, denied case included.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DEFAULT_SUBAGENT_BUDGET,
  SUBAGENT_TOOL_IDS,
  describeSubagent,
  runSubagent,
  type SubagentClient,
} from "../agents/subagent.js";
import type { ChatMessage, ChatResponse } from "../clients/api-client.js";
import { taskTool } from "../tools/task.js";
import { TOOL_PERMISSION_MAP, type ToolContext } from "../tools/index.js";
import { configManager } from "../config/index.js";

type Reply = { content?: string | null; calls?: Array<[string, string]>; finish?: string; model?: string; tokens?: number };

/** A model that answers from a script and keeps what it was sent. */
function scripted(replies: Reply[]) {
  const sent: ChatMessage[][] = [];
  const client: SubagentClient = {
    async chatWithTools(messages) {
      sent.push(messages.map((m) => ({ ...m })));
      const r = replies.shift() ?? { content: "out of script" };
      const res: ChatResponse = {
        id: "x", object: "chat.completion", created: 0, model: r.model ?? "m",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: r.content ?? null,
            tool_calls: r.calls?.map(([name, args], i) => ({ id: `c${i}`, type: "function" as const, function: { name, arguments: args } })),
          },
          finish_reason: r.finish ?? (r.calls ? "tool_calls" : "stop"),
        }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: r.tokens ?? 10 },
      };
      return res;
    },
  };
  return { client, sent };
}

let root: string;
const executed: string[] = [];
const deps = (client: SubagentClient, extra: Partial<Parameters<typeof runSubagent>[1]> = {}) => ({
  client,
  toolSpecs: [],
  projectRoot: root,
  executeTool: async (id: string, args: unknown) => {
    executed.push(`${id} ${JSON.stringify(args)}`);
    return { title: id, output: `result of ${id}`, metadata: {} };
  },
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wabisabi-sub-"));
  executed.length = 0;
});

describe("runSubagent", () => {
  test("a direct answer comes back with the model and tokens", async () => {
    const { client, sent } = scripted([{ content: "found it in a.ts:3", model: "qwen-small", tokens: 42 }]);
    const r = await runSubagent({ role: "search", objective: "where is x" }, deps(client));
    expect(r).toEqual({ ok: true, role: "search", text: "found it in a.ts:3", model: "qwen-small", tokens: 42, steps: 1 });
    expect(sent[0][0].content).toMatch(/search subagent/);
    expect(sent[0][1]).toEqual({ role: "user", content: "where is x" });
  });

  test("runs its read-only tools, feeds the results back and sums the tokens", async () => {
    const { client, sent } = scripted([
      { calls: [["grep", '{"pattern":"x"}']], tokens: 5 },
      { content: "done", tokens: 7 },
    ]);
    const r = await runSubagent({ role: "search", objective: "o" }, deps(client));
    expect(r.ok).toBe(true);
    expect(r.tokens).toBe(12);
    expect(executed).toEqual(['grep {"pattern":"x"}']);
    expect(sent[1].at(-1)).toEqual({ role: "tool", tool_call_id: "c0", content: "result of grep" });
  });

  test("a tool outside its list is refused and never runs", async () => {
    const { client, sent } = scripted([
      { calls: [["write", '{"filePath":"a","content":"b"}'], ["task", '{"role":"search","objective":"o"}']] },
      { content: "ok" },
    ]);
    await runSubagent({ role: "review", objective: "o" }, deps(client));
    expect(executed).toEqual([]);
    const toolMsgs = sent[1].filter((m) => m.role === "tool");
    expect(toolMsgs.every((m) => /can only use read, grep, glob, list/.test(m.content ?? ""))).toBe(true);
  });

  test("broken JSON arguments are reported to the model, not run", async () => {
    const { client, sent } = scripted([{ calls: [["read", "{nope"]] }, { content: "ok" }]);
    await runSubagent({ role: "summarize", objective: "o" }, deps(client));
    expect(executed).toEqual([]);
    expect(sent[1].at(-1)?.content).toBe("Error: invalid JSON arguments.");
  });

  test("a failed request (finish_reason error) is a failure, not an answer", async () => {
    const { client } = scripted([{ content: "Error: HTTP 503", finish: "error" }]);
    const r = await runSubagent({ role: "search", objective: "o" }, deps(client));
    expect(r.ok).toBe(false);
    expect(r.text).toBe("Error: HTTP 503");
  });

  test("an empty answer is a failure", async () => {
    const { client } = scripted([{ content: "   " }]);
    expect((await runSubagent({ role: "search", objective: "o" }, deps(client))).ok).toBe(false);
  });

  test("stops at the budget and says so", async () => {
    const loop = Array.from({ length: 10 }, () => ({ calls: [["list", "{}"]] as Array<[string, string]> }));
    const { client, sent } = scripted(loop);
    const r = await runSubagent({ role: "search", objective: "o" }, deps(client, { budget: { maxIterations: 3, maxTokens: 10 } }));
    expect(r.ok).toBe(false);
    expect(r.steps).toBe(3);
    expect(sent.length).toBe(3);
    expect(r.text).toMatch(/budget/);
  });

  test("a cancelled run stops before calling the model", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const { client, sent } = scripted([{ content: "x" }]);
    const r = await runSubagent({ role: "search", objective: "o" }, deps(client, { abort: ctrl.signal }));
    expect(r.ok).toBe(false);
    expect(sent.length).toBe(0);
  });

  test("defaults and the line shown in the chat", () => {
    expect(DEFAULT_SUBAGENT_BUDGET).toEqual({ maxIterations: 8, maxTokens: 4096 });
    expect([...SUBAGENT_TOOL_IDS]).toEqual(["read", "grep", "glob", "list"]);
    expect(describeSubagent({ ok: true, role: "search", text: "", model: "m", tokens: 9, steps: 1 })).toBe(
      "search · m · 9 tokens · 1 step",
    );
    expect(describeSubagent({ ok: false, role: "review", text: "", model: null, tokens: 0, steps: 2 })).toMatch(
      /unknown model .* 2 steps · failed$/,
    );
  });
});

describe("task tool", () => {
  // In memory only: configManager.update would write the user's real config.
  const cfg = configManager as unknown as { globalConfig: Record<string, any> };
  let savedTools: unknown;
  beforeEach(() => {
    savedTools = cfg.globalConfig.tools;
  });
  afterEach(() => {
    cfg.globalConfig.tools = savedTools;
  });

  const okDelegate: ToolContext["delegate"] = async (req) => ({
    ok: true, text: `answer for ${req.objective}`, line: "search · m · 1 tokens · 1 step", model: "m", tokens: 1,
  });

  test("is mapped to allowDelegate, on by default", () => {
    expect(TOOL_PERMISSION_MAP.task).toBe("allowDelegate");
  });

  test("hands the work to the delegate and returns its answer", async () => {
    let asked: unknown;
    const r = await taskTool.execute(
      { role: "search", objective: "find x" },
      { projectRoot: root, delegate: async (req) => { asked = req; return okDelegate!(req); } },
    );
    expect(asked).toEqual({ role: "search", objective: "find x" });
    expect(r.output).toBe("answer for find x");
    expect(r.title).toBe("task search · m · 1 tokens · 1 step");
    expect(r.metadata.error).toBeUndefined();
  });

  test("a failed subagent is reported as failed", async () => {
    const r = await taskTool.execute(
      { role: "review", objective: "o" },
      { projectRoot: root, delegate: async () => ({ ok: false, text: "no model", line: "l", model: null, tokens: 0 }) },
    );
    expect(r.output).toBe("The review subagent failed: no model");
    expect(r.metadata.error).toBe(true);
  });

  test("without a delegate (collab, goal, a subagent) it says it is not available", async () => {
    const r = await taskTool.execute({ role: "search", objective: "o" }, { projectRoot: root });
    expect(r.output).toMatch(/not available here/);
    expect(r.metadata.error).toBe(true);
  });

  test("denied: allowDelegate false never reaches the delegate", async () => {
    cfg.globalConfig.tools = { ...(savedTools as object), allowDelegate: false };
    let called = false;
    const r = await taskTool.execute(
      { role: "search", objective: "o" },
      { projectRoot: root, delegate: async (req) => { called = true; return okDelegate!(req); } },
    );
    expect(called).toBe(false);
    expect(r.title).toBe("Permission denied: task");
  });

  test("refuses a role that writes", async () => {
    await expect(
      taskTool.execute({ role: "build", objective: "o" } as any, { projectRoot: root, delegate: okDelegate }),
    ).rejects.toThrow();
  });
});

// The real tools, so the read-only list cannot drift from what runs.
test("the subagent's tools exist and none of them writes", async () => {
  writeFileSync(join(root, "a.txt"), "hello");
  const { readTool } = await import("../tools/read.js");
  const { toolRegistry } = await import("../tools/index.js");
  toolRegistry.register(readTool);
  const out = await toolRegistry.execute("read", { filePath: join(root, "a.txt") }, { projectRoot: root });
  expect(out.output).toMatch(/hello/);
  for (const id of SUBAGENT_TOOL_IDS) expect(["allowFileRead", "allowGrep", "allowGlob", "allowList"]).toContain(TOOL_PERMISSION_MAP[id]);
});
