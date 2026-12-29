import { existsSync } from "fs";
import { findGitBash } from "@wabisabi/core";

/** The shell that runs `bash` commands, or null when Windows has no Git Bash. */
export function findShell(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  return platform === "win32" ? findGitBash(env, exists) : env.SHELL || "/bin/bash";
}
