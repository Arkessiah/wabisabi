/**
 * The "local" privacy level, shared with the CLI (`wabisabi privacy --set local`).
 *
 * Same rule as packages/terminal/src/services/privacy-gate.ts: the check goes right
 * before a request, and the strictest source wins. The extension has no setting of its
 * own for it, so there is one place to look.
 */

const LOCAL_LEVEL = `privacy is "local" (~/.wabisabi/config.jsonc or this project's)`;
/** Unlike the level, the strategy is about who answers the chat: the Oracle ignores it. */
export const LOCAL_STRATEGY = 'the provider strategy is "local"';

/** A request that "local", the level or the strategy, does not allow. Nothing was sent. */
export class PrivacyBlockedError extends Error {
  constructor(what: string, reason = LOCAL_LEVEL) {
    super(`Blocked: ${reason}, so ${what}.`);
    this.name = "PrivacyBlockedError";
  }
}

/** Throws when the request must not leave. Given a model, checks where that model runs too. */
export type PrivacyGuard = (model?: string) => void;

/** Ollama runs models tagged "cloud" (`gpt-oss:120b-cloud`) on its own servers, not here. */
export function runsInOllamaCloud(model: string): boolean {
  return /[:-]cloud$/i.test(model.trim());
}

export function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}
