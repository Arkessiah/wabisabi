import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { configManager } from "../../config/index.js";
import { bashTool } from "../bash.js";
import * as shell from "../shell.js";

const { findShell } = shell;
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const has = (...paths: string[]) => (path: string) => paths.includes(path);

describe("findShell", () => {
  test("fuera de Windows usa SHELL, o /bin/bash si no hay", () => {
    expect(findShell("darwin", { SHELL: "/bin/zsh" })).toBe("/bin/zsh");
    expect(findShell("linux", {})).toBe("/bin/bash");
  });

  test("en Windows lo encuentra desde cualquier carpeta de git en el PATH", () => {
    for (const dir of ["cmd", "bin", "mingw64\\bin"]) {
      const git = `D:\\Git\\${dir}`;
      const bash = "D:\\Git\\bin\\bash.exe";
      expect(findShell("win32", { PATH: `C:\\otra;${git}` }, has(`${git}\\git.exe`, bash))).toBe(bash);
    }
  });

  test("en Windows mira las carpetas de instalacion si git no esta en el PATH", () => {
    expect(findShell("win32", { ProgramFiles: "C:\\Program Files" }, has(GIT_BASH))).toBe(GIT_BASH);
    const user = "C:\\Users\\a\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
    expect(findShell("win32", { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, has(user))).toBe(user);
  });

  test("en Windows no usa el bash de WSL, el SHELL de Git Bash ni una ruta relativa", () => {
    const env = { SHELL: "/usr/bin/bash", PATH: "C:\\Windows\\System32;.;tools\\cmd" };
    const exists = has(
      "C:\\Windows\\System32\\bash.exe",
      "/usr/bin/bash",
      "git.exe",
      "..\\bin\\bash.exe",
      "tools\\cmd\\git.exe",
      "tools\\bin\\bash.exe",
    );
    expect(findShell("win32", env, exists)).toBeNull();
  });
});

describe("bash sin shell disponible", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

  test("lo dice como error y no ejecuta nada", async () => {
    const tools = { ...configManager.getGlobal().tools, allowBash: true };
    spies.push(
      spyOn(configManager, "getMerged").mockReturnValue({ ...configManager.getMerged(), tools }),
      spyOn(shell, "findShell").mockReturnValue(null),
    );
    const res = await bashTool.execute({ command: "echo hola" }, { projectRoot: import.meta.dir, confirmed: true });
    expect(res.output).toContain("Git for Windows");
    expect(res.metadata).toMatchObject({ error: true });
    expect(res.metadata.exitCode).toBeUndefined();
  });
});
