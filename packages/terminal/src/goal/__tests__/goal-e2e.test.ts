/**
 * A writing goal from end to end: real bridge, worktree, permissions and CLI, in
 * a throwaway HOME. Only the model is fake. It exists because every piece passed
 * its own tests while the whole could not write a byte.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";

const CLI = join(import.meta.dir, "..", "..", "index.ts");
const DRIVER = join(import.meta.dir, "fixtures", "dispatch-goal.ts");

interface Seen { tools: string[]; system: string; results: string[] }
let home: string;
let server: ReturnType<typeof Bun.serve>;
let seen: Seen[];
let calls: (system: string) => Array<{ name: string; args: object }>;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "wabi-goal-e2e-")));
  seen = [];
  server = Bun.serve({
    port: 0,
    hostname: "localhost",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (!path.includes("chat")) return Response.json({ models: [{ name: "m" }], data: [{ id: "m" }] });
      const body = (await req.json()) as {
        messages: Array<{ role: string; content: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const results = body.messages.filter((m) => m.role === "tool").map((m) => m.content);
      const system = body.messages[0]?.content ?? "";
      seen.push({ tools: (body.tools ?? []).map((t) => t.function.name), system, results });
      const message = results.length
        ? { role: "assistant", content: "hecho" }
        : {
            role: "assistant",
            content: null,
            tool_calls: calls(system).map((c, i) => ({
              id: `c${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          };
      return Response.json({
        id: "r", object: "chat.completion", created: 1, model: "m",
        choices: [{ index: 0, message, finish_reason: "stop" }],
      });
    },
  });
  mkdirSync(join(home, ".wabisabi", "sessions"), { recursive: true });
  mkdirSync(join(home, ".wabisabi", "goals"));
  // macOS keychain: with a HOME that has none, the real one waits for a dialog.
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin", "security"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(home, "bin", "security"), 0o755);
});

afterEach(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

function configure(allowFileWrite: boolean) {
  const url = `http://localhost:${server.port}`;
  writeFileSync(join(home, ".wabisabi", "config.jsonc"), JSON.stringify({
    model: "m",
    tools: { allowFileRead: true, allowFileWrite, allowBash: true },
    providers: { substratum: { enabled: false, url }, ollama: { mode: "local", nodes: [{ name: "n", url, priority: 1 }] } },
  }));
}

function project(name: string, status = "complete") {
  const root = join(home, name);
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf-8" }).trim();
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "a.txt"), "uno\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
  git("add", "-A");
  git("commit", "-qm", "base");
  writeFileSync(join(home, ".wabisabi", "sessions", `${name}.json`), JSON.stringify({
    id: name, title: name, projectRoot: root, model: "m", agent: "build", messages: [], created: 1, updated: 1,
  }));
  writeFileSync(join(home, ".wabisabi", "goals", `${name}.json`), JSON.stringify({
    id: `goal-${name}`, sessionId: name, objective: "cambia a.txt", status, createdAt: 1, updatedAt: 1,
  }));
  return { root, git, worktree: join(home, ".wabisabi", "worktrees", `goal-${name}`) };
}

async function run(...args: string[]) {
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd: home,
    env: {
      ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1",
      PATH: `${join(home, "bin")}${delimiter}${process.env.PATH ?? ""}`,
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { out, err, code };
}

test("el objetivo escribe en su copia, se revisa con goal diff y se trae con goal apply", async () => {
  configure(true);
  const p = project("uno");
  calls = () => [
    { name: "write", args: { filePath: "a.txt", content: "dos\n" } },
    { name: "write", args: { filePath: join(p.root, "a.txt"), content: "colado\n" } },
    { name: "bash", args: { command: `touch ${join(home, "colado")}` } },
  ];

  const turn = await run(DRIVER, "uno");
  expect({ code: turn.code, err: turn.err }).toEqual({ code: 0, err: "" });

  expect(seen[0]?.tools).toContain("write");
  expect(seen[0]?.tools).not.toContain("bash");
  expect(seen[0]?.system).toContain(`Root: ${p.worktree}`);
  expect(seen[1]?.results[1]).toContain("fuera de la copia aislada");
  expect(seen[1]?.results[2]).toContain("no esta disponible");
  expect(readFileSync(join(p.worktree, "a.txt"), "utf-8")).toBe("dos\n");
  // Ni el fichero, ni los AGENTS.md/PLAN.md/TODO.md que crea una sesion normal.
  expect(p.git("status", "--porcelain")).toBe("");
  expect(existsSync(join(home, "colado"))).toBe(false);

  // One at a time: each stages the worktree, and git refuses while its index is locked.
  const diff = await run(CLI, "goal", "diff", "-s", "uno");
  const clear = await run(CLI, "goal", "clear", "-s", "uno");
  const discard = await run(CLI, "goal", "discard", "-s", "uno");
  expect(diff.out).toStartWith("diff --git");
  expect(diff.out).toContain("+dos");
  expect(clear.code).toBe(1);
  expect(clear.err).toContain("sin revisar");
  expect(discard.code).toBe(1);
  expect(discard.err).toContain("--yes");

  const apply = await run(CLI, "goal", "apply", "-s", "uno");
  expect({ code: apply.code, err: apply.err }).toEqual({ code: 0, err: "" });
  expect(readFileSync(join(p.root, "a.txt"), "utf-8")).toBe("dos\n");
  expect(p.git("log", "--format=%s")).toBe("base");
  expect(existsSync(p.worktree)).toBe(false);
}, 60_000);

test("cada proyecto lleva su contexto y sus permisos, y discard --yes lo tira", async () => {
  configure(false);
  const a = project("abierto");
  const b = project("cerrado");
  mkdirSync(join(a.root, ".wabisabi"));
  writeFileSync(join(a.root, ".wabisabi", "config.jsonc"), JSON.stringify({ tools: { allowFileRead: true, allowFileWrite: true } }));
  calls = () => [{ name: "write", args: { filePath: "a.txt", content: "dos\n" } }];

  const turn = await run(DRIVER, "abierto", "cerrado");
  expect({ code: turn.code, err: turn.err }).toEqual({ code: 0, err: "" });

  expect(seen[0]?.tools).toContain("write");
  expect(seen[0]?.system).toContain("Project: abierto");
  expect(seen[2]?.tools).not.toContain("write");
  expect(seen[2]?.system).toContain("Project: cerrado");
  expect(turn.out).toContain("tu configuracion no permite write");
  expect(readFileSync(join(b.worktree, "a.txt"), "utf-8")).toBe("uno\n");

  const discard = await run(CLI, "goal", "discard", "--yes", "-s", "abierto");
  expect({ code: discard.code, err: discard.err }).toEqual({ code: 0, err: "" });
  expect(existsSync(a.worktree)).toBe(false);
  expect(readFileSync(join(a.root, "a.txt"), "utf-8")).toBe("uno\n");
}, 60_000);
