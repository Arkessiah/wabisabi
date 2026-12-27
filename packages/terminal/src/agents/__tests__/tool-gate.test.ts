/** A read-only agent stays read-only whatever the model asks for, in the chat and in `collab`. */

import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { z } from "zod";
import { projectContext } from "../../context/index.js";
import { cortexEngine } from "../../cortex/index.js";
import * as onboarding from "../../onboarding.js";
import { ramManager } from "../../ram/index.js";
import { agentSwitcher } from "../../services/agent-switcher.js";
import * as autofixLoop from "../../services/autofix-loop.js";
import { sessionManager } from "../../session/index.js";
import { soulManager } from "../../soul/index.js";
import { defineTool, toolRegistry } from "../../tools/index.js";
import type { TerminalIO } from "../../tui/types.js";
import { BUILD_AGENT } from "../build/definition.js";
import { BuildAgent } from "../build/index.js";
import { AgentCoordinator, type AgentTask } from "../coordinator.js";
import { PLAN_AGENT } from "../plan/definition.js";
import { PlanAgent } from "../plan/index.js";
import { SearchAgent } from "../search/index.js";

type Args = Record<string, unknown>;

const noop = new Proxy({}, { get: () => () => {} });
const io = new Proxy({} as TerminalIO, {
  get: (_t, key) => (key === "showSpinner" ? () => noop : key === "confirm" ? async () => true : () => {}),
});
const call = (name: string, args: Args) => ({ id: "c", type: "function" as const, function: { name, arguments: JSON.stringify(args) } });

/** What reached the registry. Nothing runs for real. */
let executed: string[];
let spies: Array<{ mockRestore(): void }>;
let agents: any[];

beforeAll(async () => {
  // Never restored: a save scheduled here can fire later, and must not land in the user's real files.
  const dir = mkdtempSync(join(tmpdir(), "wabi-agents-"));
  (ramManager as any).file = join(dir, "ram.json");
  (soulManager as any).file = join(dir, "soul.json");
  // The CLI entrypoint registers the tools; here only their ids matter.
  for (const id of BUILD_AGENT.toolIds) {
    if (!toolRegistry.has(id)) {
      toolRegistry.register(defineTool(id, { description: id, parameters: z.object({}), execute: async () => ({ title: id, output: "", metadata: {} }) }));
    }
  }
  await projectContext.initialize();
});
beforeEach(() => {
  executed = [];
  agents = [];
  spies = [
    spyOn(toolRegistry, "execute").mockImplementation(async (name, args) => {
      executed.push([name, (args as Args).subcommand].filter(Boolean).join(" "));
      return { title: "ok", output: "ok", metadata: {} };
    }),
    // The agent records every call in the user's real soul.json, ram.json and PLAN.md.
    spyOn(soulManager, "trackToolUse").mockImplementation(() => {}),
    spyOn(ramManager, "trackFileAccess").mockImplementation(() => {}),
    spyOn(projectContext, "getProjectRoot").mockReturnValue("/no-existe"),
    spyOn(console, "log").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  agentSwitcher.set("build");
  for (const agent of agents) agent.client.destroy();
  for (const spy of spies) spy.mockRestore();
});

const DENIED: Array<[string, Args]> = [
  ...["commit", "push", "pull", "reset", "checkout", "merge", "add", "stash", "tag", "cherry-pick"].map(
    (subcommand): [string, Args] => ["git", { subcommand }],
  ),
  ["git", { subcommand: "branch", args: "-D main" }],
  ["git", { subcommand: "remote", args: "set-url origin otro" }],
  ["write", { filePath: "a.txt", content: "x" }],
  ["edit", { filePath: "a.txt", oldString: "a", newString: "b" }],
  ["bash", { command: "git push" }],
];
const QUERIES = ["status", "diff", "log", "show", "branch", "remote"];

function make(Agent: typeof PlanAgent | typeof SearchAgent | typeof BuildAgent) {
  const agent = new Agent({ model: "m", provider: "ollama" } as never, io) as any;
  agents.push(agent);
  return (name: string, args: Args) => agent.executeToolCall(call(name, args)) as Promise<{ title: string; output: string }>;
}

describe("chat", () => {
  for (const [label, Agent] of [["plan", PlanAgent], ["search", SearchAgent]] as const) {
    test(`${label}: ni cambia el repositorio ni usa tools que no tiene`, async () => {
      const run = make(Agent);
      for (const [name, args] of DENIED) {
        const res = await run(name, args);
        expect({ name, args, title: res.title }).toEqual({ name, args, title: "Denied" });
      }
      expect(executed).toEqual([]);
    });

    test(`${label}: consulta git y lee`, async () => {
      const run = make(Agent);
      for (const subcommand of QUERIES) await run("git", { subcommand });
      await run("read", { filePath: "a.txt" });
      expect(executed).toEqual([...QUERIES.map((q) => `git ${q}`), "read"]);
    });
  }

  test("build conserva todo", async () => {
    const run = make(BuildAgent);
    await run("git", { subcommand: "commit", message: "x" });
    await run("write", { filePath: "a.txt", content: "x" });
    expect(executed).toEqual(["git commit", "write"]);
  });

  test("Tab a mitad de un turno quita tools al momento, y no las da hasta el siguiente mensaje", async () => {
    const run = make(BuildAgent);
    agentSwitcher.set("plan");
    for (const [name, args] of DENIED) expect((await run(name, args)).output).toContain("BUILD");
    await run("git", { subcommand: "status" });
    expect(executed).toEqual(["git status"]);

    const plan = make(PlanAgent);
    agentSwitcher.set("build");
    expect((await plan("write", { filePath: "a.txt", content: "x" })).title).toBe("Denied");
  });
});

describe("sesion entera", () => {
  /** Runs the real REPL: each input is a message, or a function that acts like a key press. */
  async function session(Agent: typeof PlanAgent | typeof BuildAgent, inputs: Array<string | (() => void)>) {
    const output: string[] = [];
    const queue = [...inputs, "exit"];
    const replIo = new Proxy({} as TerminalIO, {
      get: (_t, key) => {
        if (key === "showSpinner") return () => noop;
        if (key === "confirm") return async () => true;
        if (key === "writeOutput") return (text: string) => void output.push(text);
        if (key !== "readInput") return () => {};
        return async () => {
          while (typeof queue[0] === "function") (queue.shift() as () => void)();
          return queue.shift() as string;
        };
      },
    });
    for (const [target, method, value] of [
      [sessionManager, "create", {}], [sessionManager, "addMessage", undefined], [projectContext, "initialize", undefined],
      [soulManager, "load", undefined], [soulManager, "trackSession", undefined], [soulManager, "trackProjectContext", undefined],
      [soulManager, "trackInteraction", undefined], [soulManager, "trackModelUse", undefined], [soulManager, "trackResponseAccepted", undefined],
      [cortexEngine, "checkAvailability", false], [cortexEngine, "classify", { canAnswerLocally: false, confidence: 0 }],
    ] as Array<[any, string, unknown]>) {
      spies.push(spyOn(target, method).mockImplementation((() => value) as never));
    }
    spies.push(spyOn(onboarding, "isFirstRun").mockReturnValue(false));
    const agent = new Agent({ model: "m", provider: "ollama" } as never, replIo) as any;
    agents.push(agent);
    agent.client.detectProvider = async () => "ollama";
    const turns: Array<{ system: string; tools: string[]; messages: string[] }> = [];
    agent.streamResponse = async () => {
      turns.push({
        system: agent.conversationHistory[0].content,
        tools: agent.toolSpecs.map((t: { function: { name: string } }) => t.function.name),
        messages: agent.conversationHistory.slice(1).map((m: { content: string }) => m.content),
      });
      return { content: `respuesta ${turns.length}`, tool_calls: [] };
    };
    await agent.run();
    return { turns, output: output.join("\n") };
  }

  test("Tab cambia las instrucciones y las tools, y conserva la conversacion", async () => {
    const { turns } = await session(BuildAgent, ["uno", () => agentSwitcher.cycle(), "dos", () => agentSwitcher.set("build"), "tres"]);
    expect(turns.map((t) => t.tools)).toEqual([BUILD_AGENT.toolIds, PLAN_AGENT.toolIds, BUILD_AGENT.toolIds]);
    expect(turns.map((t) => [BUILD_AGENT, PLAN_AGENT].findIndex((d) => t.system.startsWith(d.systemPrompt)))).toEqual([0, 1, 0]);
    expect(turns[2].messages).toEqual(["uno", "respuesta 1", "dos", "respuesta 2", "tres"]);
  });

  test("una sesion de plan empieza en plan aunque el selector diga build", async () => {
    const { turns } = await session(PlanAgent, ["uno"]);
    expect(turns[0].tools).toEqual(PLAN_AGENT.toolIds);
    expect(agentSwitcher.get()).toBe("plan");
  });

  test("/autofix no arranca en un agente de solo lectura", async () => {
    const autofix = spyOn(autofixLoop, "runAutofixLoop").mockResolvedValue({ success: true, finalMessage: "" } as never);
    spies.push(autofix);
    const { output } = await session(BuildAgent, [() => agentSwitcher.set("plan"), "/autofix"]);
    expect(autofix).not.toHaveBeenCalled();
    expect(output).toContain("switch to BUILD");
  });
});

test("collab: las tareas de plan y search tampoco, y build si", async () => {
  for (const agent of ["plan", "search", "build"] as const) {
    executed = [];
    const coordinator = new AgentCoordinator({ model: "m", provider: "ollama" } as never) as any;
    agents.push(coordinator);
    let turn = 0;
    const seen: string[] = [];
    coordinator.client.chatWithTools = async (messages: Array<{ role: string; content: string }>) => {
      if (turn++ === 0) {
        const tool_calls = [call("git", { subcommand: "push" }), call("bash", { command: "x" }), call("git", { subcommand: "status" })];
        return { choices: [{ message: { content: null, tool_calls } }] };
      }
      seen.push(...messages.filter((m) => m.role === "tool").map((m) => m.content));
      return { choices: [{ message: { content: "hecho" } }] };
    };
    const task: AgentTask = { id: "t", agent, prompt: "p", status: "pending" };
    await coordinator.execute({ strategy: "sequential", description: "d", tasks: [task] });
    expect(executed).toEqual(agent === "build" ? ["git push", "bash", "git status"] : ["git status"]);
    expect(seen.filter((s) => s.includes("denied"))).toHaveLength(agent === "build" ? 0 : 2);
  }
});
