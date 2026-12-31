/**
 * What the user picked: which sources models may come from, and the model.
 *
 * Nothing picked means nothing here applies and the config decides, with the order
 * of its strategy (`provider-strategy.ts`).
 * Once something is picked it is an order, not a preference: the model's source
 * answers or the request fails. It never moves to another source by itself.
 */

import { AsyncLocalStorage } from "async_hooks";
import { z } from "zod";
import { configManager } from "../config/index.js";
import { PrivacyLevel, privacyManager } from "./privacy-manager.js";
import { strategySources } from "./provider-strategy.js";

/** "api": the services the user pays with their own keys (`api-services.ts`). */
export const SOURCES = ["ollama", "substratum", "api"] as const;
export type Source = (typeof SOURCES)[number];

export const ModelRouteSchema = z.object({
  /** Sources allowed, in the order the user enabled them: a typed name is looked up in it. */
  sources: z.array(z.enum(SOURCES)).min(1).optional(),
  model: z.string().optional(),
  /** Where `model` was picked from. Two sources may have a model with the same name. */
  source: z.enum(SOURCES).optional(),
});
export type ModelRoute = z.infer<typeof ModelRouteSchema>;

/** What a goal keeps of all this, for the daemon. */
export interface Choice {
  privacy?: "local";
  route?: ModelRoute;
}

/** The choice cannot be followed. The message says what to change. */
export class ModelRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelRouteError";
  }
}

const work = new AsyncLocalStorage<() => Choice>();
let picked: ModelRoute | undefined;
let locked = false;

const isOnlyOllama = (sources: Source[] | undefined) => sources?.length === 1 && sources[0] === "ollama";

/**
 * Run `fn` under the choice of the work it does. The daemon works for several
 * sessions at once, so it cannot be global; and a parameter would have to reach
 * every client and tool, where forgetting one is a leak.
 *
 * @param read called on every check, so a change applies while `fn` runs
 */
export function withChoice<T>(read: () => Choice, fn: () => T): T {
  return work.run(read, fn);
}

/** The choice of the work in progress, if it is running under one. */
export function workChoice(): Choice | undefined {
  return work.getStore()?.();
}

/** Whether "local" was asked for in this process (`--privacy`, a menu), not in the config. */
export function isProcessLocal(): boolean {
  return locked || privacyManager.getLevel() === PrivacyLevel.LEVEL_1_LOCAL_ONLY;
}

/** This session started as "local": its client stays that way, so no selector or menu may say otherwise. */
export function lockLocal(): void {
  locked = true;
  privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
}

export function isLockedLocal(): boolean {
  return locked;
}

/** This process's choice. `--privacy local` and the privacy menu are the same choice as "only Ollama". */
export function processChoice(): Choice {
  if (isProcessLocal()) {
    const { model, source } = picked ?? {};
    return { privacy: "local", route: { sources: ["ollama"], ...(source === "ollama" ? { model, source } : {}) } };
  }
  // Picked "only Ollama" and then loosened from the privacy menu: the menu came last.
  const route = isOnlyOllama(picked?.sources) ? { ...picked, sources: undefined } : picked;
  return route && (route.sources || route.model) ? { route } : {};
}

/** The route a request made now has to follow, or undefined when nothing was picked. */
export function currentRoute(): ModelRoute | undefined {
  return (workChoice() ?? processChoice()).route;
}

/** Sources in use: the ones picked, or the ones in the config. */
export function activeSources(): Source[] {
  return processChoice().route?.sources ?? configSources();
}

/** The ones of the strategy, in its order. Empty if it only allows Substratum and that is off. */
export function configSources(): Source[] {
  const providers = configManager.getMerged().providers ?? configManager.getProviders();
  return strategySources(providers.substratum.enabled);
}

export function pickSources(sources: Source[]): void {
  if (sources.length === 0) throw new ModelRouteError("at least one source is needed");
  if (locked && !isOnlyOllama(sources)) throw new ModelRouteError("this process only uses Ollama");
  const keepsModel = picked?.source && sources.includes(picked.source);
  picked = { sources: [...new Set(sources)], ...(keepsModel ? { model: picked!.model, source: picked!.source } : {}) };
  if (isOnlyOllama(picked.sources)) privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
  else if (isProcessLocal()) privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
}

/** Without `source`, the model is looked up by name in the sources in use. */
export function pickModel(model: string, source?: Source): void {
  picked = { ...picked, model, source };
}

/**
 * Pick again what a session was using. A goal still open wins over the session's
 * own record: it may have been changed from outside, and the daemon follows it.
 * Returns false when there was something and it cannot be read.
 */
export function restoreRoute(session: { route?: unknown }, goal?: Choice | null, keepModel = false): boolean {
  const saved = goal?.privacy === "local"
    ? { ...goal.route, sources: ["ollama"] }
    : goal?.route ?? session.route;
  if (saved === undefined) return true;
  const { success, data } = ModelRouteSchema.safeParse(saved);
  if (!success) return false;
  if (data.sources) pickSources(data.sources);
  if (data.model && !keepModel) pickModel(data.model, data.source);
  return true;
}

/** Back to what the config says. For tests. */
export function clearPick(): void {
  picked = undefined;
  locked = false;
}

export function sourceName(source: Source): string {
  return { ollama: "Ollama", substratum: "Substratum", api: "API keys" }[source];
}

export function describeRoute(route: ModelRoute): string {
  const sources = route.sources?.map((s) => sourceName(s)).join(" + ");
  const only = route.sources?.length === 1 ? "solo " : "";
  return [sources && `${only}${sources}`, route.model].filter(Boolean).join(" · ");
}
