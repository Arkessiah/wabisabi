/**
 * Subagents inside the chat agent (ARK-483): task calls of one turn run in
 * parallel, other tools keep their order, and the per-message cap holds.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, spyOn } from "bun:test";
import { projectContext } from "../context/index.js";
import { z } from "zod";
import { SearchAgent } from "../agents/search/index.js";
import { defineTool, toolRegistry, type ToolDefinition } from "../tools/index.js";
import { taskTool } from "../tools/task.js";
import { listTool } from "../tools/list.js";
import { configManager } from "../config/index.js";
import { ramManager } from "../ram/index.js";
import { soulManager } from "../soul/index.js";
import type { TerminalIO } from "../tui/types.js";

/** Any IO method is a no-op; a spinner is an object of no-ops. */
const noop = new Proxy({}, { get: () => () => {} });
const io = new Proxy({} as TerminalIO, {
  get: (_t, key) => (key === "showSpinner" ? () => noop : key === "confirm" ? async () => true : () => {}),
});

const call = (id: string, name: string, args: object) => ({
  id, type: "function" as const, function: { name, arguments: JSON.stringify(args) },
});

let agent: any;
beforeAll(async () => {
  await projectContext.initialize();
});
const cfg = configManager as unknown as { globalConfig: Record<string, any> };
let savedCap: unknown;
let tracking: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  agent = new SearchAgent({ model: "m", provider: "ollama" } as any, io);
  savedCap = cfg.globalConfig.maxSubagentsPerMessage;
  // The agent records every tool call in the user's real soul.json and ram.json.
  tracking = [
    spyOn(soulManager, "trackToolUse").mockImplementation(() => {}),
    spyOn(ramManager, "trackFileAccess").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  cfg.globalConfig.maxSubagentsPerMessage = savedCap;
  toolRegistry.register(taskTool);
  toolRegistry.register(listTool);
  agent.client.destroy();
  for (const spy of tracking) spy.mockRestore();
});

describe("task calls in one turn", () => {
  test("run in parallel, and results keep the model's order", async () => {
    const order: string[] = [];
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((r) => (release = r));
    // Finishes only once BOTH task calls are running: sequential would hang.
    toolRegistry.register(
      defineTool("task", {
        description: "fake",
        parameters: z.object({ role: z.string(), objective: z.string() }),
        async execute(args) {
          if (++started === 2) release();
          await bothStarted;
          order.push(`task ${args.objective}`);
          return { title: "t", output: `done ${args.objective}`, metadata: {} };
        },
      }) as ToolDefinition,
    );
    toolRegistry.register(
      defineTool("list", {
        description: "fake",
        parameters: z.object({}).passthrough(),
        async execute() {
          order.push("list");
          return { title: "l", output: "listed", metadata: {} };
        },
      }) as ToolDefinition,
    );

    const calls = [
      call("a", "task", { role: "search", objective: "A" }),
      call("b", "list", {}),
      call("c", "task", { role: "search", objective: "C" }),
    ];
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("tasks ran one after another")), 2000));
    const results = (await Promise.race([agent.executeToolCalls(calls), timeout])) as any[];

    expect(results.map((r) => r.call.id)).toEqual(["a", "b", "c"]);
    expect(results.map((r) => r.result.output)).toEqual(["done A", "listed", "done C"]);
    expect(order).toContain("list");
  });
});

describe("subagents per message", () => {
  test("past the cap a subagent is not started, and says why", async () => {
    cfg.globalConfig.maxSubagentsPerMessage = 2;
    agent.subagentsThisMessage = 2;
    const r = await agent.delegate({ role: "search", objective: "o" });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/limit of 2 subagents per message/);
    expect(agent.subagentsThisMessage).toBe(2);
  });

  test("0 turns subagents off", async () => {
    cfg.globalConfig.maxSubagentsPerMessage = 0;
    const r = await agent.delegate({ role: "summarize", objective: "o" });
    expect(r.ok).toBe(false);
    expect(r.line).toMatch(/not started \(limit 0\)/);
  });

  test("the default cap is 4", async () => {
    const { GlobalConfigSchema } = await import("../config/schema.js");
    expect(GlobalConfigSchema.parse({}).maxSubagentsPerMessage).toBe(4);
  });
});
