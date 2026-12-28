/**
 * `/autofix` commits and rolls back on its own, so what matters here is what it
 * must never do: lose the user's work or run text written by the model.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RamManager } from "../ram/index.js";
import { runAutofixLoop } from "../services/autofix-loop.js";

// Every test spawns a dozen git processes. They take under 1 s, but Windows CI runners
// sometimes stall one of them for several seconds, past bun's 5 s default.
// Hooks have a limit of their own, so they need it too.
const TIMEOUT_MS = process.platform === "win32" ? 20_000 : 5_000;

let repo: string;
let ramDir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf-8" }).trim();
const subjects = () => git("log", "--format=%s").split("\n");

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "wabi-autofix-"));
  ramDir = mkdtempSync(join(tmpdir(), "wabi-autofix-ram-"));
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", ".git/hooks");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "code.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "first");
  appendFileSync(join(repo, "code.txt"), "two\n");
  git("commit", "-qam", "user work");
}, TIMEOUT_MS);

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(ramDir, { recursive: true, force: true });
}, TIMEOUT_MS);

function run(fix: () => string, testCommand = "exit 1", maxAttempts = 1) {
  let calls = 0;
  return runAutofixLoop(
    { maxAttempts, testCommand, cwd: repo, timeout: 10_000 },
    async () => {
      calls++;
      return fix();
    },
    () => {},
    new RamManager(join(ramDir, "ram.json")),
  ).then((result) => ({ result, calls }));
}

const edit = (description = "a fix") => () => {
  appendFileSync(join(repo, "code.txt"), "agent\n");
  return description;
};

describe("runAutofixLoop", () => {
  it("refuses to start with uncommitted changes and leaves them alone", async () => {
    writeFileSync(join(repo, "mine.txt"), "not committed");
    const { result, calls } = await run(edit());

    expect(result.success).toBe(false);
    expect(result.finalMessage).toContain("mine.txt");
    expect(calls).toBe(0);
    expect(readFileSync(join(repo, "mine.txt"), "utf-8")).toBe("not committed");
    expect(subjects()).toEqual(["user work", "first"]);
  }, TIMEOUT_MS);

  it("refuses to start outside a repository with commits", async () => {
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    const { result, calls } = await run(edit());
    expect(result.finalMessage).toContain("needs a git repository");
    expect(calls).toBe(0);
  }, TIMEOUT_MS);

  it("stops without a reset when its commit is rejected", async () => {
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho hook says no >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const { result, calls } = await run(edit(), "exit 1", 3);

    expect(result.finalMessage).toContain("hook says no");
    expect(calls).toBe(1);
    expect(subjects()).toEqual(["user work", "first"]);
    expect(readFileSync(join(repo, "code.txt"), "utf-8")).toBe("one\ntwo\nagent\n");
  }, TIMEOUT_MS);

  it("does not run a command written in the description", async () => {
    const { result } = await run(edit("use $(touch pwned) and `touch pwned2`"));
    expect(result.attempts).toBe(1);
    expect(existsSync(join(repo, "pwned"))).toBe(false);
    expect(existsSync(join(repo, "pwned2"))).toBe(false);
  }, TIMEOUT_MS);

  it("rolls back only its own commit after each failed attempt", async () => {
    const { result, calls } = await run(edit(), "exit 1", 2);
    expect(calls).toBe(2);
    expect(result.experiments.map((e) => [e.result, e.reverted])).toEqual([
      ["fail", true],
      ["fail", true],
    ]);
    expect(subjects()).toEqual(["user work", "first"]);
    expect(readFileSync(join(repo, "code.txt"), "utf-8")).toBe("one\ntwo\n");
  }, TIMEOUT_MS);

  it("does not overwrite an edit made while the tests run", async () => {
    const { result } = await run(edit(), "echo typed>>code.txt && exit 1", 3);
    // The initial run already edits the file; the attempt commits it and the next run edits it again.
    expect(result.finalMessage).toContain("Could not roll back");
    expect(result.experiments.at(-1)?.reverted).toBe(false);
    expect(readFileSync(join(repo, "code.txt"), "utf-8").match(/typed/g)?.length).toBe(2);
  }, TIMEOUT_MS);

  it("keeps the commit when the tests pass", async () => {
    const { result } = await run(edit("real fix"), "git grep -q agent -- code.txt");
    expect(result.success).toBe(true);
    expect(subjects()[0]).toBe("autofix: attempt 1 - real fix");
  }, TIMEOUT_MS);

  it("records an attempt that changed nothing as skipped and not reverted", async () => {
    const { result } = await run(() => "nothing");
    expect(result.experiments[0]).toMatchObject({ result: "skipped", reverted: false });
    expect(subjects()).toEqual(["user work", "first"]);
  }, TIMEOUT_MS);
});
