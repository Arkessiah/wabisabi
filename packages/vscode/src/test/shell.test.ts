/**
 * The shell behind the bash tool: Git Bash on Windows, never cmd.exe or WSL.
 * CI also runs this file on Windows, where the last test uses the real one.
 */
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as os from "os";
import "./vscode-mock";
import * as shell from "../shell";

let ToolExecutor: typeof import("../tool-executor").ToolExecutor;
beforeAll(async () => {
  ({ ToolExecutor } = await import("../tool-executor"));
});

const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const run = (command: string, answer: "once" | "deny" = "once") =>
  new ToolExecutor(os.tmpdir(), {
    permissions: () => ({}),
    isLocalOnly: () => false,
    confirm: async () => answer,
  }).execute("bash", JSON.stringify({ command }), "build");

describe("commandShell", () => {
  test("uses Git Bash on Windows", () => {
    const env = { ProgramFiles: "C:\\Program Files" };
    expect(shell.commandShell("win32", env, (path) => path === GIT_BASH)).toBe(GIT_BASH);
  });

  test("finds nothing on Windows when the only bash is WSL", () => {
    const wsl = "C:\\Windows\\System32\\bash.exe";
    expect(shell.commandShell("win32", { PATH: "C:\\Windows\\System32" }, (path) => path === wsl)).toBeNull();
  });

  test("stays on /bin/sh elsewhere", () => {
    expect(shell.commandShell("darwin", { SHELL: "/bin/zsh" })).toBe("/bin/sh");
    expect(shell.commandShell("linux", {})).toBe("/bin/sh");
  });
});

describe("the bash tool", () => {
  let spy: { mockRestore(): void } | undefined;
  afterEach(() => {
    spy?.mockRestore();
    spy = undefined;
  });

  test("says Git for Windows is missing and runs nothing", async () => {
    spy = spyOn(shell, "commandShell").mockReturnValue(null);
    const { output } = await run("echo ran");
    expect(output).toContain("Git for Windows");
    expect(output).not.toContain("ran");
  });

  test("a denied command does not run", async () => {
    expect((await run("echo ran", "deny")).output).toBe("Tool call was rejected by the user.");
  });

  test("runs POSIX syntax, quotes included", async () => {
    expect((await run(`X='a b'; printf '%s\\n' "$X" | tr a-z A-Z && test -d .`)).output).toBe("A B");
  });

  test("reports the exit code", async () => {
    expect((await run("echo bad >&2; exit 3")).output).toMatch(/^Exit 3\nbad/);
  });

  test.if(process.platform === "win32")("on Windows it is really Git Bash", async () => {
    expect((await run("uname -s; echo $BASH_VERSION")).output).toMatch(/^(MINGW|MSYS)\S*\n\d+\./);
  });
});
