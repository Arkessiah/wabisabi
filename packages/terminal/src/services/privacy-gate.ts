/**
 * Privacy gate: whether this process may send anything to a model outside Ollama.
 *
 * The check belongs right before a request, not in the UI. Every source counts and
 * the strictest wins, so a cloned repo whose `.wabisabi/config.jsonc` says "hybrid"
 * cannot loosen the user's "local".
 */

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

/**
 * The config files are read on every call: a long session or the daemon must obey
 * `wabisabi privacy --set local` run from another terminal.
 *
 * @param requested the level the caller was created with, if any
 */
export function isLocalOnly(requested?: string): boolean {
  return (
    requested === "local" ||
    privacyManager.getLevel() === PrivacyLevel.LEVEL_1_LOCAL_ONLY ||
    configManager.readPrivacy("global") === "local" ||
    // Before a project is loaded, the one in the current folder already counts.
    configManager.readPrivacy("project", configManager.getProjectDir() ?? projectContext.detectProjectRoot()) === "local"
  );
}

/** Ollama runs models tagged "cloud" (`gpt-oss:120b-cloud`) on its own servers, not here. */
export function assertRunsLocally(model: string): void {
  if (/[:-]cloud$/i.test(model.trim())) {
    throw new PrivacyBlockedError(`the model "${model}" cannot be used: Ollama runs it in its cloud`);
  }
}
