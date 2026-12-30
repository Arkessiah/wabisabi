/**
 * Bun loads `.env` and `bunfig.toml` from the folder it starts in, before our
 * first line. In a cloned repo that means its proxy, its server address and,
 * through bunfig's `preload`, its code. Only flags on the `bun` command stop it:
 * the shebang in index.ts and the launchers of install.sh / install.ps1 set them.
 */
import { existsSync } from "fs";
import { join } from "path";

const FLAGS = ["--config=", "--env-file="];

/** Every name Bun looks for; which ones it loads depends on NODE_ENV. */
const PROJECT_FILES = [
  "bunfig.toml",
  ...["", ".development", ".production", ".test"].flatMap((env) => [`.env${env}`, `.env${env}.local`]),
];

/** The flags this process was started with, for the copies of itself it starts. */
export function launchFlags(execArgv: string[] = process.execArgv): string[] {
  return execArgv.filter((arg) => FLAGS.some((flag) => arg.startsWith(flag)));
}

/** Files of `dir` that Bun may have loaded into this process. */
export function loadedProjectFiles(dir: string, execArgv: string[] = process.execArgv): string[] {
  if (FLAGS.every((flag) => execArgv.some((arg) => arg.startsWith(flag)))) return [];
  return PROJECT_FILES.filter((name) => existsSync(join(dir, name)));
}
