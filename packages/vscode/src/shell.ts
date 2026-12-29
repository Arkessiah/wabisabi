import { existsSync } from "fs";
import { findGitBash } from "@wabisabi/core";

/**
 * The shell that runs `bash` commands, or null when Windows has no Git Bash.
 *
 * Outside Windows it is /bin/sh, not the CLI's `SHELL`: the one execSync already
 * used, so commands keep working the same.
 */
export function commandShell(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  return platform === "win32" ? findGitBash(env, exists) : "/bin/sh";
}
