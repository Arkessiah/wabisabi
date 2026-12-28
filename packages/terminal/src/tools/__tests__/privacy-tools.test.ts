/**
 * Under "local" no tool may take the code out: `web` and git transfers are denied,
 * and `bash` runs only what the user has just confirmed. Each denial checks that
 * nothing happened, next to a control without "local" where it does.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BuildAgent } from "../../agents/build/index.js";
import type { ChatResponse } from "../../clients/api-client.js";
import { configManager } from "../../config/index.js";
import { projectContext } from "../../context/index.js";
import { runHeadlessTurn } from "../../goal/headless.js";
import { ramManager } from "../../ram/index.js";
import { agentSwitcher } from "../../services/agent-switcher.js";
import { PrivacyLevel, privacyManager } from "../../services/privacy-manager.js";
import type { SessionInfo } from "../../session/types.js";
import { soulManager } from "../../soul/index.js";
import type { TerminalIO } from "../../tui/types.js";
import { bashTool } from "../bash.js";
import { gitTool } from "../git.js";
import { toolRegistry } from "../index.js";
import { webTool } from "../web.js";

const BLOCKED = 'privacy is "local"';
const PAGE = { url: "http://web.test/?q=SECRETO" };
const realFetch = globalThis.fetch;

let dir: string;
let project: string;
let remote: string;
let fetched: string[];
let spies: { mockRestore(): void }[];

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" }).trim();
const setLocal = (root = project) => {
  mkdirSync(join(root, ".wabisabi"), { recursive: true });
  writeFileSync(join(root, ".wabisabi", "config.jsonc"), '{ "privacy": "local" }');
};
const remoteBranches = () => git(remote, "branch", "--list");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wabi-privacy-tools-"));
  project = join(dir, "project");
  remote = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", remote);
  git(dir, "init", "-q", "-b", "main", project);
  git(project, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "uno");
  git(project, "remote", "add", "origin", remote);

  fetched = [];
  globalThis.fetch = (async (input: string | URL) => {
    fetched.push(String(input));
    return new Response("hola", { headers: { "content-type": "text/plain" } });
  }) as unknown as typeof fetch;

  const config = { ...configManager.getMerged(), tools: { ...configManager.getGlobal().tools, allowBash: true, allowGit: true, allowWeb: true } };
  spies = [
    spyOn(configManager, "getMerged").mockReturnValue(config),
    spyOn(configManager, "getGlobalConfigPath").mockReturnValue(join(dir, "home", "config.jsonc")),
  ];
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
  for (const tool of [webTool, gitTool, bashTool]) toolRegistry.register(tool);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const spy of spies) spy.mockRestore();
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
  rmSync(dir, { recursive: true, force: true });
});

describe("web", () => {
  test("con local no pide nada; sin local si", async () => {
    expect((await webTool.execute(PAGE, { projectRoot: project })).output).toBe("hola");
    expect(fetched).toEqual([PAGE.url]);

    setLocal();
    const res = await webTool.execute(PAGE, { projectRoot: project });
    expect(res.output).toContain(BLOCKED);
    expect(res.metadata).toMatchObject({ error: true, blocked: true });
    expect(fetched).toHaveLength(1);
  });

  test("tambien con --privacy local o el menu", async () => {
    privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
    expect((await webTool.execute(PAGE, { projectRoot: project })).output).toContain(BLOCKED);
    expect(fetched).toEqual([]);
  });

  test("desde una subcarpeta del proyecto tambien cuenta", async () => {
    setLocal();
    mkdirSync(join(project, "sub"));
    expect((await webTool.execute(PAGE, { projectRoot: join(project, "sub") })).output).toContain(BLOCKED);
  });
});

describe("git", () => {
  const run = (subcommand: string, args?: string) =>
    gitTool.execute({ subcommand, args } as never, { projectRoot: project });

  test("con local no se sube nada; sin local si", async () => {
    setLocal();
    for (const sub of ["push", "pull"]) expect((await run(sub, "origin main")).output).toContain(BLOCKED);
    expect(remoteBranches()).toBe("");

    rmSync(join(project, ".wabisabi"), { recursive: true });
    expect((await run("push", "origin main")).metadata.error).toBe(false);
    expect(remoteBranches()).toContain("main");
  });

  test("con local tampoco transfiere por otro subcomando", async () => {
    git(project, "push", "-q", "origin", "main:otra");
    git(project, "update-ref", "-d", "refs/remotes/origin/otra");
    setLocal();
    for (const args of ["update", "show origin"]) {
      const res = await run("remote", args);
      expect(res.metadata.error).toBe(true);
      expect(res.output).toContain("not allowed");
    }
    expect(git(project, "branch", "-r")).toBe("");

    rmSync(join(project, ".wabisabi"), { recursive: true });
    await run("remote", "update");
    expect(git(project, "branch", "-r")).toContain("origin/otra");
  });

  test("con local lo que no usa la red funciona", async () => {
    setLocal();
    for (const sub of ["status", "log", "branch", "remote"]) {
      expect({ sub, error: (await run(sub)).metadata.error }).toEqual({ sub, error: false });
    }
  });
});

describe("bash", () => {
  const marker = () => join(project, "ejecutado");
  const touch = () => ({ command: `touch "${marker()}"` });

  test("con local y sin nadie que confirme no se ejecuta; sin local si", async () => {
    setLocal();
    const res = await bashTool.execute(touch(), { projectRoot: project });
    expect(res.output).toContain(BLOCKED);
    expect(existsSync(marker())).toBe(false);

    rmSync(join(project, ".wabisabi"), { recursive: true });
    await bashTool.execute(touch(), { projectRoot: project });
    expect(existsSync(marker())).toBe(true);
  });

  describe("en el chat", () => {
    /** The chat with /approve on, answering `answer` to every question. */
    async function chat(answer: boolean) {
      const asked: string[] = [];
      const shown: string[] = [];
      const io = new Proxy({} as TerminalIO, {
        get: (_t, key) => {
          if (key === "showSpinner") return () => ({ stop() {}, update() {} });
          if (key === "confirm") return async (m: string) => (asked.push(m), answer);
          if (key === "writeOutput") return (text: string) => shown.push(text);
          return () => {};
        },
      });
      spies.push(
        spyOn(projectContext, "getProjectRoot").mockReturnValue(project),
        spyOn(soulManager, "trackToolUse").mockImplementation(() => {}),
        spyOn(ramManager, "trackFileAccess").mockImplementation(() => {}),
      );
      agentSwitcher.set("build");
      const agent = new BuildAgent({ model: "m", provider: "ollama" } as never, io) as any;
      agent.autoApprove = true;
      const command = `${" ".repeat(60)}${touch().command}`;
      await agent.executeToolCall({ id: "c", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } });
      agent.client.destroy();
      return { asked, shown: shown.join("\n") };
    }

    test("con local pregunta aunque este /approve, y un no lo impide", async () => {
      setLocal();
      const { asked, shown } = await chat(false);
      expect(asked).toHaveLength(1);
      expect(shown).toContain(touch().command);
      expect(existsSync(marker())).toBe(false);
    });

    test("con local y un si se ejecuta", async () => {
      setLocal();
      expect((await chat(true)).asked).toHaveLength(1);
      expect(existsSync(marker())).toBe(true);
    });

    test("sin local /approve sigue sin preguntar", async () => {
      expect((await chat(false)).asked).toEqual([]);
      expect(existsSync(marker())).toBe(true);
    });
  });
});

test("un objetivo autonomo obedece al local de su proyecto, no al de su copia de trabajo", async () => {
  const worktree = join(dir, "worktree");
  git(project, "worktree", "add", "-q", "--detach", worktree);
  const turn = async () => {
    const replies = [
      { content: null, tool_calls: [{ id: "c", type: "function", function: { name: "web", arguments: JSON.stringify(PAGE) } }] },
      { content: "fin" },
    ];
    const client = {
      chatWithTools: async () => ({ choices: [{ message: { role: "assistant", ...replies.shift() } }] }) as unknown as ChatResponse,
    };
    const session = { id: "s", projectRoot: project, messages: [] } as unknown as SessionInfo;
    await runHeadlessTurn(client, session, "sys", "p", { policy: "inherit", projectRoot: worktree, toolIds: ["web"] });
  };

  await turn();
  expect(fetched).toHaveLength(1);
  setLocal();
  await turn();
  expect(fetched).toHaveLength(1);
});
