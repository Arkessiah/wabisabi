/** A read-only agent stays read-only whatever the model asks for, in the chat and in `collab`. */

import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { projectContext } from "../../context/index.js";
import { ramManager } from "../../ram/index.js";
import { agentSwitcher } from "../../services/agent-switcher.js";
import { soulManager } from "../../soul/index.js";
import { toolRegistry } from "../../tools/index.js";
import type { TerminalIO } from "../../tui/types.js";
import { BuildAgent } from "../build/index.js";
import { AgentCoordinator, type AgentTask } from "../coordinator.js";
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

beforeAll(() => projectContext.initialize());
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

  test("al pasar de build a plan con Tab, git queda en consulta", async () => {
    const run = make(BuildAgent);
    agentSwitcher.set("plan");
    expect((await run("git", { subcommand: "push" })).output).toContain("BUILD");
    await run("git", { subcommand: "status" });
    agentSwitcher.set("build");
    await run("git", { subcommand: "push" });
    expect(executed).toEqual(["git status", "git push"]);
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
