/**
 * Which model to ask for, given the configured one and what the provider
 * serves (GET /v1/models). A configured model the provider does not have
 * would fail on the first message, so another one is used instead and the
 * caller says so.
 */

/** Ollama lists "llama3.2" as "llama3.2:latest"; both name the same model. */
export function sameModel(a: string, b: string): boolean {
  const strip = (m: string) => m.replace(/:latest$/, "");
  return strip(a) === strip(b);
}

/** Names Ollama uses for embedding-only models (nomic-embed-text, mxbai-embed-large, bge-m3...). */
const EMBEDDING = /embed|^bge-|\/bge-|minilm/i;

export interface ModelChoice {
  model: string;
  /** True when the configured model is not served and another was picked. */
  substituted: boolean;
}

export function pickModel(configured: string, available: string[]): ModelChoice {
  if (available.length === 0) return { model: configured, substituted: false };
  const match = available.find((m) => sameModel(m, configured));
  if (match) return { model: match, substituted: false };
  // An embedding model cannot chat at all, so it is never a stand-in.
  const chat = available.filter((m) => !EMBEDDING.test(m));
  return { model: chat[0] ?? available[0], substituted: true };
}
