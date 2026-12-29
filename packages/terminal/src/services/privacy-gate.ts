/**
 * Privacy gate: whether this process may send anything to a model outside Ollama.
 *
 * The check belongs right before a request, not in the UI. Every source counts and
 * the strictest wins, so a cloned repo whose `.wabisabi/config.jsonc` says "hybrid"
 * cannot loosen the user's "local".
 */

import { AsyncLocalStorage } from "async_hooks";
import { configManager } from "../config/index.js";
import { projectContext } from "../context/index.js";
import { PrivacyLevel, privacyManager } from "./privacy-manager.js";

/** A request the "local" level does not allow. Nothing was sent. */
export class PrivacyBlockedError extends Error {
  constructor(what: string) {
    super(`Blocked: privacy is "local", so ${what}. See: wabisabi privacy --show`);
    this.name = "PrivacyBlockedError";
  }
}

const work = new AsyncLocalStorage<() => string | undefined>();

/**
 * Run `fn` under the level of the work it does, besides the process's own. The
 * daemon works for several sessions at once, so the level cannot be global; and a
 * parameter would have to reach every client and tool, where forgetting one is a leak.
 *
 * @param level read on every check, so it may tighten while `fn` runs
 */
export function withPrivacy<T>(level: () => string | undefined, fn: () => T): T {
  return work.run(level, fn);
}

/** Whether "local" was asked for in this process (`--privacy` or the menu), not in the config. */
export function isProcessLocal(): boolean {
  return privacyManager.getLevel() === PrivacyLevel.LEVEL_1_LOCAL_ONLY;
}

/**
 * The config files are read on every call: a long session or the daemon must obey
 * `wabisabi privacy --set local` run from another terminal.
 *
 * @param requested the level the caller was created with, if any
 * @param root the project the caller works for; the daemon serves several, so the
 *   one that is loaded may be another. By default, the loaded one
 */
export function isLocalOnly(requested?: string, root?: string): boolean {
  const project = root
    ? projectContext.detectProjectRoot(root)
    : // Before a project is loaded, the one in the current folder already counts.
      configManager.getProjectDir() ?? projectContext.detectProjectRoot();
  return (
    requested === "local" ||
    isProcessLocal() ||
    work.getStore()?.() === "local" ||
    configManager.readPrivacy("global") === "local" ||
    configManager.readPrivacy("project", project) === "local"
  );
}

/**
 * Why "local" does not let a tool run, in words for the model, or null.
 *
 * `bash` cannot be checked: any command may reach the network. So a person has to
 * see each one, and where nobody can (`batch`, `stream`, `collab`) it does not run.
 */
export function localToolProblem(
  toolId: string,
  args: unknown,
  ctx: { projectRoot: string; privacyRoot?: string; confirmed?: boolean },
): string | null {
  if (!["web", "git", "bash"].includes(toolId)) return null;
  if (!isLocalOnly(undefined, ctx.privacyRoot ?? ctx.projectRoot)) return null;

  if (toolId === "web") return "the web tool cannot be used";
  if (toolId === "git") {
    const { subcommand } = args as { subcommand: string };
    return subcommand === "push" || subcommand === "pull" ? `git ${subcommand} cannot be used` : null;
  }
  return ctx.confirmed ? null : "bash needs the user to confirm each command, and nobody can do it here";
}

/** Ollama runs models tagged "cloud" (`gpt-oss:120b-cloud`) on its own servers, not here. */
export function assertRunsLocally(model: string): void {
  if (/[:-]cloud$/i.test(model.trim())) {
    throw new PrivacyBlockedError(`the model "${model}" cannot be used: Ollama runs it in its cloud`);
  }
}
