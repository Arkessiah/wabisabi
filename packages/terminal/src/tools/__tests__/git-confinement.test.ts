/**
 * The git tool runs without asking, so its arguments must not read or write
 * outside the project, nor run a program.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gitTool } from "../git.js";

let base: string;
let root: string;

type GitArgs = Parameters<typeof gitTool.execute>[0];
const run = (subcommand: GitArgs["subcommand"], args?: string, message?: string) =>
  gitTool.execute({ subcommand, args, message }, { projectRoot: root, sessionId: "s" });
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "wabi-git-")));
  root = join(base, "proyecto");
  mkdirSync(root);
  mkdirSync(join(base, "fuera"));
  writeFileSync(join(base, "fuera", "x.txt"), "ficticia\n");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@test.com");
  git("config", "user.name", "Test");
  git("init", "-q", "--bare", join(base, "remoto.git"));
  git("remote", "add", "origin", "../remoto.git");
  writeFileSync(join(root, "a.txt"), "uno\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "inicial");
  git("push", "-q", "-u", "origin", "main");
  writeFileSync(join(root, "a.txt"), "uno\ndos\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

async function expectBlocked(subcommand: GitArgs["subcommand"], args: string) {
  const res = await run(subcommand, args);
  expect({ args, blocked: res.metadata.blocked }).toEqual({ args, blocked: true });
  expect(res.output).not.toContain("ficticia");
  expect(existsSync(join(base, "fuera", "nuevo.txt"))).toBe(false);
}

test("diff no compara ficheros de fuera, con --no-index o sin el", async () => {
  await expectBlocked("diff", "--no-index a.txt ../fuera/x.txt");
  await expectBlocked("diff", "--no-index -- a.txt a.txt");
  // Git turns no-index on by itself when one of two paths is outside.
  await expectBlocked("diff", "a.txt ../fuera/x.txt");
  await expectBlocked("diff", `-- a.txt ${join(base, "fuera", "x.txt")}`);
});

test.skipIf(process.platform === "win32")("diff tampoco sale por un enlace simbolico", async () => {
  symlinkSync(join(base, "fuera"), join(root, "enlace"));
  await expectBlocked("diff", "a.txt enlace/x.txt");
});

test("ningun argumento lee un fichero cualquiera", async () => {
  for (const args of ["-F ../fuera/x.txt v1", "-aF../fuera/x.txt v1", "--file=../fuera/x.txt v1", "--fil ../fuera/x.txt v1"]) {
    await expectBlocked("tag", args);
  }
  await expectBlocked("merge", "-F ../fuera/x.txt main");
  for (const sub of ["add", "checkout", "reset", "stash"] as const) {
    await expectBlocked(sub, "--pathspec-from-file=../fuera/x.txt");
  }
});

test("ningun argumento escribe un fichero cualquiera", async () => {
  for (const sub of ["diff", "log", "show"] as const) await expectBlocked(sub, "--output=../fuera/nuevo.txt");
  await expectBlocked("diff", "--output ../fuera/nuevo.txt");
  await expectBlocked("stash", "show -p --output=../fuera/nuevo.txt");
});

test("ningun argumento ejecuta un programa, tampoco abreviado", async () => {
  const command = `touch\${IFS}${join(base, "fuera", "nuevo.txt")};:`;
  await expectBlocked("pull", `--upload-pack=${command} origin main`);
  await expectBlocked("pull", `--upload-p=${command} origin main`);
  await expectBlocked("push", `--receive-pack=${command} origin main`);
  await expectBlocked("push", `--exec=${command} origin main`);
  await expectBlocked("push", `--exe=${command} origin main`);
});

test("el uso normal sigue igual", async () => {
  const ok: [GitArgs["subcommand"], string?, string?][] = [
    ["status"],
    ["diff"],
    ["diff", "a.txt"],
    ["diff", "-- a.txt"],
    ["diff", "--stat HEAD -- a.txt"],
    ["diff", "main..HEAD"],
    ["diff", "..origin/main"],
    ["diff", "HEAD:a.txt a.txt"],
    ["log", "--oneline -5 -F --grep=inicial"],
    ["show", "HEAD"],
    ["branch", "otra"],
    ["add", "."],
    ["commit", undefined, "explica --no-index y --output=x"],
    ["tag", "-a v1", "version"],
    ["tag", "-f v1"],
    ["push", "--force-with-lease origin main"],
    ["pull", "--rebase origin main"],
    ["checkout", "-b nueva"],
    ["merge", "--ff-only main"],
    ["reset", "--soft HEAD~1"],
  ];
  for (const [sub, args, message] of ok) {
    const res = await run(sub, args, message);
    expect({ sub, args, code: res.metadata.exitCode, out: res.metadata.exitCode ? res.output : "" }).toEqual({ sub, args, code: 0, out: "" });
  }
});
