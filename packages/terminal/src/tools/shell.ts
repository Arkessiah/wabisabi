import { existsSync } from "fs";
import { win32 } from "path";

type Env = Record<string, string | undefined>;

/**
 * The shell that runs `bash` commands, or null when Windows has no Git Bash.
 *
 * On Windows neither `SHELL` nor a `bash` found on PATH can be used: Git Bash sets
 * `SHELL` to a POSIX path that cannot be spawned, and `System32\bash.exe` is WSL,
 * another system with its own files. So bash is located from the Git installation.
 */
export function findShell(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (platform !== "win32") return env.SHELL || "/bin/bash";

  const candidates: string[] = [];
  for (const entry of (env.PATH ?? env.Path ?? "").split(";")) {
    const dir = entry.trim().replace(/^"|"$/g, "");
    // A relative entry would let the open project supply its own bash.exe.
    if (!win32.isAbsolute(dir) || !exists(win32.join(dir, "git.exe"))) continue;
    // git.exe lives in <Git>\cmd, <Git>\bin or <Git>\mingw64\bin.
    candidates.push(win32.join(dir, "..", "bin", "bash.exe"), win32.join(dir, "..", "..", "bin", "bash.exe"));
  }
  if (env.ProgramFiles) candidates.push(win32.join(env.ProgramFiles, "Git", "bin", "bash.exe"));
  if (env.LOCALAPPDATA) candidates.push(win32.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));

  return candidates.find(exists) ?? null;
}
