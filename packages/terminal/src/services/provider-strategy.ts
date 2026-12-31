/**
 * The strategies of the CLI: in which sources, and in which order, a model is
 * looked up when the user has not picked anything with /sources or /model.
 *
 * On purpose this is not what the VS Code extension does (`provider-manager.ts`):
 * there a source that fails is replaced by the next one. Here it is an error, the
 * same as with a picked source, so the code never goes where it was not expected.
 */

import { configManager } from "../config/index.js";
import type { GlobalConfig } from "../config/schema.js";
import { tr } from "./language.js";

export type StrategyId = GlobalConfig["providerStrategy"];
type StrategySource = "ollama" | "substratum";

interface Strategy {
  id: StrategyId;
  label: string;
  sources: StrategySource[];
}

/** One Ollama or several is decided by the configured nodes, so both read the same here. */
export const STRATEGIES: Strategy[] = [
  { id: "local", label: "Ollama Local", sources: ["ollama"] },
  { id: "cluster", label: "Ollama Cluster", sources: ["ollama"] },
  { id: "cloud", label: "Substratum Cloud", sources: ["substratum"] },
  { id: "cluster-cloud", label: "Cluster + Cloud", sources: ["ollama", "substratum"] },
  { id: "hybrid-local-first", label: "Local + Cloud", sources: ["ollama", "substratum"] },
  { id: "hybrid-cloud-first", label: "Cloud + Local", sources: ["substratum", "ollama"] },
  { id: "hybrid-full", label: "Full Hybrid", sources: ["ollama", "substratum"] },
];

export function isStrategyId(id: string): id is StrategyId {
  return STRATEGIES.some((s) => s.id === id);
}

export function currentStrategy(): Strategy {
  const id = configManager.getMerged().providerStrategy;
  return STRATEGIES.find((s) => s.id === id)!;
}

/** Kept short: the palette is 60 columns wide. */
export function describeStrategy({ id, sources }: Strategy): string {
  const [first, second] = sources.map((s) => (s === "ollama" ? "Ollama" : "Substratum"));
  if (second) return tr(`busca en ${first} y luego en ${second}`, `looks in ${first}, then ${second}`);
  if (id === "cluster") return tr("solo tus nodos de Ollama", "only your Ollama nodes");
  return tr(`solo ${first}`, `only ${first}`);
}

/**
 * The strategy orders and leaves out, it never turns Substratum on. Empty when it
 * only allows Substratum and that is off.
 */
export function strategySources(substratumEnabled: boolean): StrategySource[] {
  return currentStrategy().sources.filter((s) => s !== "substratum" || substratumEnabled);
}
