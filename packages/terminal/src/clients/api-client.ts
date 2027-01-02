/**
 * WabiSabi API Client
 *
 * HTTP client for Substratum and OpenAI-compatible backends.
 * Supports: auth headers, retries with exponential backoff,
 * request timeouts, simple chat, tool-calling, and SSE streaming.
 */

import type { ToolSpec } from "../tools/index.js";
import type { ProvidersConfig } from "../config/schema.js";
import { OllamaCluster, type ClusterNodeStatus } from "./ollama-cluster.js";
import { authManager } from "../auth/index.js";
import { assertServiceEnabled, listServices, serviceFetch, serviceModels, serviceOf, type ApiService } from "../services/api-services.js";
import { tr } from "../services/language.js";
import { configSources, currentRoute, ModelRouteError, sourceName, type ModelRoute, type Source } from "../services/model-route.js";
import { assertRunsLocally, isLocalOnly, PrivacyBlockedError } from "../services/privacy-gate.js";
import { currentStrategy, strategySources } from "../services/provider-strategy.js";
import { SUBAGENT_ROLE_HEADER, type SubagentRole } from "@wabisabi/core";

// ── Types ──────────────────────────────────────────────────────

export interface CLIOptions {
  /** `--model` was given: it wins over the one a reopened session was using. */
  modelFromCli?: boolean;
  // Legacy (backward-compat)
  substratum?: string;
  ollama?: string;
  model: string;
  apiKey?: string;
  privacy?: string;
  allowFileRead?: boolean;
  allowFileWrite?: boolean;
  allowSystemCommands?: boolean;
  // New provider system
  providers?: ProvidersConfig;
  provider?: "substratum" | "ollama";
  /** Output cap per answer (config maxTokens). Unset, each server applies its own: Substratum 2048. */
  maxTokens?: number;
  /** Sampling temperature (config temperature, 0–2). Unset or out of range, it is not sent. */
  temperature?: number;
  /**
   * Set on a subagent's client (ARK-483): sent to Substratum as
   * x-substratum-task so model "auto" picks a model sized for the role.
   */
  subagentRole?: SubagentRole;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ChatResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: string;
      content: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason: string;
  }>;
  usage?: TokenUsage;
}

export interface StreamDelta {
  content?: string;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: {
      name?: string;
      arguments?: string;
    };
  }>;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface StreamResult {
  content: string;
  tool_calls: ToolCall[];
  finish_reason: string;
  usage?: TokenUsage;
  /** The model that answered: Substratum's choice for "auto", else what the server reports. */
  servedModel?: string;
}

/** The model name that asks Substratum to choose the model for each request. */
export const SUBSTRATUM_AUTO_MODEL = "auto";

// ── Retry & Timeout ───────────────────────────────────────────

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 120_000;

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Provider Types ────────────────────────────────────────────

export type ProviderType = "substratum" | "ollama" | "custom";

export interface ProviderStatus {
  type: ProviderType;
  url: string;
  available: boolean;
  models?: string[];
}

/**
 * True when the request got as far as a server. The provider probe has a short
 * timeout, so a busy server can fail it and still take the request: in that case
 * "not configured" would hide the real failure.
 */
function reachedProvider(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "Request timed out" || error.message.startsWith("HTTP "))
  );
}

function formatNetworkError(error: unknown, providerUrl: string): string {
  if (error instanceof TypeError) {
    return `Cannot connect to ${providerUrl}. Check that the server is running and accessible.`;
  }
  if (error instanceof Error && error.message === "Request timed out") {
    return `Request to ${providerUrl} timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`;
  }
  return error instanceof Error ? error.message : String(error);
}

// ── Client ─────────────────────────────────────────────────────

export interface BillingInfo {
  planId: string | null;
  balance: string | null;
  tokensUsedThisPeriod: number | null;
  includedTokensRemaining: number | null;
  canMakeRequests: boolean | null;
}

export function parseBillingInfo(data: unknown): BillingInfo {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    planId: str(d.planId),
    balance: str(d.creditBalanceFormatted),
    tokensUsedThisPeriod: num(d.tokensUsedThisPeriod),
    includedTokensRemaining: num(d.includedTokensRemaining),
    canMakeRequests: typeof d.canMakeRequests === "boolean" ? d.canMakeRequests : null,
  };
}

export interface AccountProfile {
  id: string | null;
  email: string | null;
  role: string | null;
  status: string | null;
  twoFactorEnabled: boolean | null;
}

/** Substratum's GET /me body ({ user: {...} }); a missing field is null. */
export function parseAccountProfile(data: unknown): AccountProfile {
  const root = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const u = (root.user && typeof root.user === "object" ? root.user : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    id: str(u.id),
    email: str(u.email),
    role: str(u.role),
    status: str(u.status),
    twoFactorEnabled: typeof u.twoFactorEnabled === "boolean" ? u.twoFactorEnabled : null,
  };
}

/** Why an account read failed: the caller tells the user what to do about it. */
export type AccountReadFailure = "unauthorized" | "unavailable";

export interface ContributeTargets {
  communities: Array<{ id: string; name: string }>;
  defaultCommunityId: string | null;
}

export type ContributeRequest =
  | { amountCents: number; communityId?: string }
  | { amountCents: number; recipientEmail: string };

/**
 * "unknown": no answer in time or the connection broke. The donation may have
 * gone through; retrying with the SAME idempotency key never charges twice.
 */
export type ContributeResult =
  | { kind: "done"; donationId: string; amountCents: number; replayed: boolean }
  | { kind: "rejected"; status: number; message: string }
  | { kind: "unknown" };

/** `failed`: API services that did not answer. The others are still listed. */
export type SourceModels = { ok: true; models: string[]; failed?: string[] } | { ok: false; error: string };

function isRouted(route: ModelRoute | undefined): route is ModelRoute {
  return Boolean(route?.sources || route?.source);
}

/** Ollama lists `name:latest` for what everyone calls `name`. */
function hasModel(models: string[], model: string): boolean {
  return models.includes(model) || models.includes(`${model}:latest`);
}

/** Stands for the address of an API service: only `postToService` sends there, with that service's key. */
const API_SERVICE = "api-service";

async function listApiModels(only?: ApiService): Promise<SourceModels> {
  try {
    const services = only ? [only] : listServices();
    const results = await Promise.allSettled(services.map(serviceModels));
    const failed = results.flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : []));
    if (failed.length === services.length) {
      return {
        ok: false,
        error: failed.join("; ") || tr("no has añadido ninguna API key (wabisabi keys add)", "you have not added any API key (wabisabi keys add)"),
      };
    }
    const models = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
    return { ok: true, models, ...(failed.length ? { failed } : {}) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

const NO_SUBSTRATUM_URL = () => tr(
  "No hay ninguna dirección de Substratum puesta. Ponla con `wabisabi login` o en providers.substratum.url de ~/.wabisabi/config.jsonc.",
  "No Substratum address is set. Set it with `wabisabi login` or in providers.substratum.url of ~/.wabisabi/config.jsonc.",
);

export class ApiClient {
  private substratumUrl: string;
  private substratumEnabled: boolean;
  private ollamaCluster: OllamaCluster;
  private apiKey: string | undefined;
  private activeProvider: ProviderType = "substratum";
  private activeNodeName: string | null = null;
  private providerChecked = false;
  private providerAvailable = false;
  /** Why no source can be used, when it is known. */
  unavailableReason: string | undefined;
  private forcedProvider: ProviderType | null = null;
  private privacy: string | undefined;
  /** Privacy when the provider was detected: changing it mid-session means detecting again. */
  private detectedAsLocal = false;
  model: string;
  private maxTokens: number | undefined;
  private temperature: number | undefined;
  private subagentRole: CLIOptions["subagentRole"];

  constructor(options: CLIOptions) {
    this.subagentRole = options?.subagentRole;
    this.privacy = options?.privacy;
    this.model = options?.model || "llama3.2";
    this.maxTokens = options?.maxTokens;
    const t = options?.temperature;
    this.temperature = typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= 2 ? t : undefined;
    this.apiKey =
      options?.apiKey ||
      process.env.WABISABI_API_KEY ||
      process.env.OPENAI_API_KEY;

    if (options?.providers) {
      // New provider config format
      const { substratum, ollama } = options.providers;
      this.substratumUrl = substratum.url;
      this.substratumEnabled = substratum.enabled;
      if (substratum.apiKey) this.apiKey = this.apiKey || substratum.apiKey;
      this.ollamaCluster = new OllamaCluster(ollama.nodes);
    } else {
      // Legacy: single URLs
      this.substratumUrl = options?.substratum || "";
      this.substratumEnabled = Boolean(options?.substratum);
      const ollamaUrl = options?.ollama || "http://localhost:11434";
      this.ollamaCluster = new OllamaCluster([
        { name: "local", url: ollamaUrl, priority: 5 },
      ]);
    }

    if (options?.provider) {
      this.forcedProvider = options.provider;
    }
  }

  private substratumChatUrl(): string {
    if (!this.substratumUrl) throw new ModelRouteError(NO_SUBSTRATUM_URL());
    return `${this.substratumUrl}/v1/chat/completions`;
  }

  /** Whether chat requests go to Substratum (resolves the provider first). */
  async usesSubstratum(): Promise<boolean> {
    return (await this.getProviderUrl()) === `${this.substratumUrl}/v1/chat/completions`;
  }

  /**
   * Get the active provider URL for chat completions: the source picked, or the one
   * the strategy gives. Only "local" and `--provider` go through detection.
   */
  private async getProviderUrl(): Promise<string> {
    const local = isLocalOnly(this.privacy);
    const detects = local || (this.forcedProvider && !isRouted(currentRoute()));
    if (!detects) this.providerChecked = false; // Detect again if the choice is ever dropped.
    else if (!this.providerChecked || local !== this.detectedAsLocal) {
      await this.detectProvider();
    }
    if (local) return this.localChatUrl();

    const source = await this.pickedSource();
    if (source) return this.sourceChatUrl(source);

    // From here on, only `--provider`.
    if (this.activeProvider === "ollama") {
      const node = this.ollamaCluster.getActiveNode();
      if (node) {
        this.activeNodeName = node.name;
        return `${node.url}/v1/chat/completions`;
      }
      // Fallback to substratum if cluster has no healthy nodes
      if (this.substratumEnabled) {
        return this.substratumChatUrl();
      }
    }
    return this.substratumChatUrl();
  }

  /**
   * The source for this client's model: the one picked, or the first of the strategy
   * that has it. Null when `--provider` decides. Throws when it cannot be told:
   * guessing would send the code somewhere the user did not choose.
   */
  async pickedSource(): Promise<Source | null> {
    const route = currentRoute();
    if (!isRouted(route)) {
      assertServiceEnabled(this.model, []);
      return this.forcedProvider ? null : this.strategySource();
    }
    // A subagent's model may not be the one picked: it is looked up like a typed name.
    const sources = route.sources ?? configSources();

    if (this.model === SUBSTRATUM_AUTO_MODEL) {
      if (sources.includes("substratum") || route.source === "substratum") return "substratum";
      throw new ModelRouteError(tr(
        'El modelo "auto" lo elige Substratum, y Substratum no está marcado. Elige otro con /model.',
        'Model "auto" is chosen by Substratum, and Substratum is not enabled. Pick a model with /model.',
      ));
    }
    if (route.source && route.model === this.model) return route.source;
    assertServiceEnabled(this.model, sources);
    return this.lookUp(sources);
  }

  /** Nothing was picked. The strategy is read on every request: Ctrl+P may have changed it. */
  private async strategySource(): Promise<Source> {
    const { label } = currentStrategy();
    // This client's own setting: the shared config may already be another project's.
    const sources = strategySources(this.substratumEnabled);
    if (sources.length === 0) {
      throw new ModelRouteError(tr(
        `La estrategia "${label}" solo usa Substratum, y está desactivado. Actívalo con "wabisabi config --wizard" o cambia la estrategia en Ctrl+P.`,
        `The "${label}" strategy only uses Substratum, and it is off. Turn it on with "wabisabi config --wizard" or change the strategy in Ctrl+P.`,
      ));
    }
    if (this.model === SUBSTRATUM_AUTO_MODEL) {
      if (sources.includes("substratum")) return "substratum";
      const why = this.substratumEnabled
        ? tr(`la estrategia "${label}" no lo usa`, `the "${label}" strategy does not use it`)
        : tr("está desactivado", "it is off");
      throw new ModelRouteError(tr(
        `El modelo "auto" lo elige Substratum, y ${why}. Elige otro con /model o cambia la estrategia en Ctrl+P.`,
        `Model "auto" is chosen by Substratum, and ${why}. Pick another with /model or change the strategy in Ctrl+P.`,
      ));
    }
    try {
      return await this.lookUp(sources);
    } catch (error) {
      if (!(error instanceof ModelRouteError)) throw error;
      throw new ModelRouteError(error.message + this.strategyHint());
    }
  }

  /** Ends an error with what decided the source, when it was the strategy and not a choice. */
  private strategyHint(): string {
    if (this.forcedProvider || isRouted(currentRoute())) return "";
    const { label } = currentStrategy();
    return ` ${tr(
      `Lo decide la estrategia "${label}", que se cambia en Ctrl+P.`,
      `The "${label}" strategy decides it; change it in Ctrl+P.`,
    )}`;
  }

  /** The source went down after it was chosen: name it and the strategy, not only "unable to connect". */
  private failUnreachable(error: unknown): never {
    const hint = this.strategyHint();
    if (!hint || reachedProvider(error)) throw error;
    const name = sourceName(this.activeProvider === "ollama" ? "ollama" : "substratum");
    throw new ModelRouteError(tr(`${name} no responde.`, `${name} is not responding.`) + hint);
  }

  private async lookUp(sources: Source[]): Promise<Source> {
    if (sources.length === 1) return sources[0];
    const key = `${sources.join()}|${this.model}`;
    if (this.lookedUp?.key !== key) this.lookedUp = { key, source: await this.findModel(this.model, sources) };
    return this.lookedUp.source;
  }

  /** The first of `sources` that has the model. Throws if none has it or one cannot tell. */
  async findModel(model: string, sources: Source[]): Promise<Source> {
    for (const source of sources) {
      // Only the service in its name can have it: another one being down says nothing about it.
      const service = source === "api" ? serviceOf(model) : undefined;
      if (source === "api" && !service) continue;
      const list = await this.listSource(source, service);
      // Going on would answer from another source because this one is down.
      if (!list.ok) {
        throw new ModelRouteError(tr(
          `No se puede saber dónde está "${model}": ${list.error}. Elige otro modelo o cambia las fuentes (/sources).`,
          `Cannot tell where "${model}" is: ${list.error}. Pick another model or change the sources (/sources).`,
        ));
      }
      if (hasModel(list.models, model)) return source;
    }
    const names = sources.map((s) => sourceName(s));
    throw new ModelRouteError(tr(
      `El modelo "${model}" no está en ${names.join(" ni en ")}. Mira los que hay con /model.`,
      `Model "${model}" is not in ${names.join(" or ")}. See the available ones with /model.`,
    ));
  }

  private lookedUp: { key: string; source: Source } | undefined;

  /** No fallback here either: the source answers or it is an error. */
  private async sourceChatUrl(source: Source): Promise<string> {
    this.activeProvider = source === "api" ? "custom" : source;
    this.providerAvailable = true;
    this.activeNodeName = null;
    if (source === "substratum") return this.substratumChatUrl();
    if (source === "api") return API_SERVICE;

    if (!this.ollamaCluster.hasHealthyNodes()) await this.ollamaCluster.checkAllNodes();
    const node = this.ollamaCluster.getActiveNode();
    if (!node) throw new ModelRouteError(tr(
        "Ollama no responde. Arráncalo, o elige otro modelo con /model.",
        "Ollama is not responding. Start it, or pick another model with /model.",
      ) + this.strategyHint());
    this.ollamaCluster.startHealthChecks(); // To notice a better node coming back.
    this.activeNodeName = node.name;
    return `${node.url}/v1/chat/completions`;
  }

  /** The service in the model's name. It may have been removed since it was picked. */
  private apiService(): ApiService {
    const service = serviceOf(this.model);
    if (!service) {
      throw new ModelRouteError(tr(
        `"${this.model}" no es de ninguno de tus servicios con API key. Mira los que hay con /model.`,
        `"${this.model}" is not from any of your API key services. See the available ones with /model.`,
      ));
    }
    return service;
  }

  /** The models of one source. A source that fails is an error, never an empty list. */
  async listSource(source: Source, only?: ApiService): Promise<SourceModels> {
    if (source === "ollama") {
      await this.ollamaCluster.checkAllNodes();
      if (!this.ollamaCluster.hasHealthyNodes()) return { ok: false, error: tr("Ollama no responde", "Ollama is not responding") };
      return { ok: true, models: this.ollamaCluster.getAllModels() };
    }
    if (isLocalOnly(this.privacy)) return { ok: false, error: tr('la privacidad es "local"', 'privacy is "local"') };
    if (source === "api") return listApiModels(only);
    if (!this.substratumUrl) return { ok: false, error: NO_SUBSTRATUM_URL() };
    try {
      const res = await fetch(`${this.substratumUrl}/v1/models`, {
        headers: await this.getHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 401 || res.status === 403) return { ok: false, error: tr("Substratum pide iniciar sesión (wabisabi login)", "Substratum needs you to log in (wabisabi login)") };
      if (!res.ok) return { ok: false, error: tr(`Substratum respondió HTTP ${res.status}`, `Substratum answered HTTP ${res.status}`) };
      const data = (await res.json()) as { data?: Array<{ id: string }> };
      if (!Array.isArray(data.data)) return { ok: false, error: tr("Substratum envió una lista que no se entiende", "Substratum sent a list that cannot be read") };
      return { ok: true, models: [SUBSTRATUM_AUTO_MODEL, ...data.data.map((m) => m.id).filter((id) => id !== SUBSTRATUM_AUTO_MODEL)] };
    } catch {
      return { ok: false, error: tr("Substratum no responde", "Substratum is not responding") };
    }
  }

  /** Under "local" there is no fallback: a healthy Ollama node or an error. */
  private localChatUrl(): string {
    if (this.forcedProvider === "substratum") {
      throw new PrivacyBlockedError("Substratum cannot be used (--provider substratum)");
    }
    if (this.model === SUBSTRATUM_AUTO_MODEL) {
      throw new PrivacyBlockedError('model "auto" cannot be used: Substratum chooses it. Set an Ollama model');
    }
    assertRunsLocally(this.model);
    const node = this.activeProvider === "ollama" ? this.ollamaCluster.getActiveNode() : null;
    if (!node) {
      this.providerChecked = false; // Ollama may be up by the next request.
      throw new PrivacyBlockedError("only Ollama can answer, and no Ollama node is responding");
    }
    this.activeNodeName = node.name;
    return `${node.url}/v1/chat/completions`;
  }

  /**
   * Detect which provider is available: the one of `--provider`, only Ollama under
   * "local", or the source of the model.
   */
  async detectProvider(): Promise<ProviderType> {
    this.providerChecked = true;
    this.detectedAsLocal = isLocalOnly(this.privacy);
    const mayUseSubstratum = !this.detectedAsLocal;

    // If forced, only check that one
    if (this.forcedProvider === "ollama") {
      await this.ollamaCluster.checkAllNodes();
      if (this.ollamaCluster.hasHealthyNodes()) {
        this.activeProvider = "ollama";
        this.providerAvailable = true;
        this.ollamaCluster.startHealthChecks();
        return "ollama";
      }
    }

    if (this.forcedProvider === "substratum") {
      const ok = mayUseSubstratum && (await this.checkSubstratum());
      if (ok) return "substratum";
      this.providerAvailable = false;
      return "substratum";
    }

    if (!this.forcedProvider && mayUseSubstratum) return this.detectSource();

    // Try Ollama cluster
    await this.ollamaCluster.checkAllNodes();
    if (this.ollamaCluster.hasHealthyNodes()) {
      this.activeProvider = "ollama";
      this.providerAvailable = true;
      this.ollamaCluster.startHealthChecks();
      return "ollama";
    }

    // No provider available
    this.providerAvailable = false;
    return "substratum";
  }

  /** Says where the model will run, without failing: each request tells what is wrong. */
  private async detectSource(): Promise<ProviderType> {
    this.providerAvailable = false;
    this.unavailableReason = undefined;
    try {
      const source = await this.pickedSource();
      if (source === "substratum") await this.checkSubstratum();
      else if (source) await this.sourceChatUrl(source);
    } catch (error) {
      if (!(error instanceof ModelRouteError)) throw error;
      this.providerAvailable = false; // `sourceChatUrl` sets it before looking for a node.
      this.unavailableReason = error.message;
    }
    return this.activeProvider;
  }

  private async checkSubstratum(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const headers = await this.getHeaders();
      const res = await fetch(`${this.substratumUrl}/v1/models`, {
        signal: controller.signal,
        headers,
      });
      clearTimeout(timeout);
      if (res.ok) {
        this.activeProvider = "substratum";
        this.providerAvailable = true;
        return true;
      }
    } catch {}
    return false;
  }

  /**
   * Get status of all configured providers.
   */
  async getProviderStatus(): Promise<ProviderStatus[]> {
    const results: ProviderStatus[] = [];

    // Check Substratum
    if (isLocalOnly(this.privacy)) {
      results.push({ type: "substratum", url: this.substratumUrl, available: false });
    } else try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const headers = await this.getHeaders();
      const res = await fetch(`${this.substratumUrl}/v1/models`, {
        signal: controller.signal,
        headers,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const data = await res.json();
        results.push({
          type: "substratum",
          url: this.substratumUrl,
          available: true,
          models: data.data?.map((m: any) => m.id) || [],
        });
      } else {
        results.push({ type: "substratum", url: this.substratumUrl, available: false });
      }
    } catch {
      results.push({ type: "substratum", url: this.substratumUrl, available: false });
    }

    // Check Ollama cluster nodes
    await this.ollamaCluster.checkAllNodes();
    for (const nodeStatus of this.ollamaCluster.getStatus()) {
      results.push({
        type: "ollama",
        url: nodeStatus.url,
        available: nodeStatus.healthy,
        models: nodeStatus.models,
      });
    }

    return results;
  }

  /** Get the active provider type */
  getActiveProvider(): ProviderType {
    return this.activeProvider;
  }

  /** Check if any provider was detected as available */
  isProviderAvailable(): boolean {
    return this.providerAvailable;
  }

  /** Get cluster node status for diagnostics */
  getClusterStatus(): ClusterNodeStatus[] {
    return this.ollamaCluster.getStatus();
  }

  /** Cleanup timers and resources */
  destroy(): void {
    this.ollamaCluster.destroy();
  }

  private async getHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    // 1. Try authManager (JWT with auto-refresh / API key)
    const authHeaders = await authManager.getAuthHeaders();
    if (Object.keys(authHeaders).length > 0) {
      Object.assign(headers, authHeaders);
    } else if (this.apiKey) {
      // 2. Fallback to constructor apiKey
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }

    // 3. Add session ID if available (Substratum terminal endpoints)
    const sessionId = authManager.getSessionId();
    if (sessionId) {
      headers["X-Session-ID"] = sessionId;
    }

    return headers;
  }

  /** The Substratum session goes to Substratum only: Ollama has no use for it. */
  private async chatHeaders(url: string): Promise<Record<string, string>> {
    if (url === `${this.substratumUrl}/v1/chat/completions`) return this.getHeaders();
    return {
      "Content-Type": "application/json",
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }

  /**
   * Fetch with retry + exponential backoff + timeout.
   */
  private async fetchRetry(
    url: string,
    init: RequestInit,
    retries = MAX_RETRIES,
    send: (init: RequestInit) => Promise<Response> = (request) => fetch(url, request),
  ): Promise<Response> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        REQUEST_TIMEOUT_MS,
      );

      try {
        const response = await send({ ...init, signal: controller.signal });
        clearTimeout(timeout);

        if (response.ok || !RETRYABLE_STATUS.has(response.status)) {
          return response;
        }

        lastError = new Error(
          `HTTP ${response.status}: ${response.statusText}`,
        );

        // Respect Retry-After header
        const retryAfter = response.headers.get("Retry-After");
        if (retryAfter && attempt < retries) {
          await sleep(
            Math.min(parseInt(retryAfter, 10) * 1000 || BASE_DELAY_MS, 30_000),
          );
          continue;
        }
      } catch (error) {
        clearTimeout(timeout);
        lastError = error;

        // Don't retry user aborts
        if (
          error instanceof DOMException &&
          error.name === "AbortError"
        ) {
          throw new Error("Request timed out");
        }

        // Only retry network errors (TypeError = fetch failure)
        if (!(error instanceof TypeError)) throw error;
      }

      if (attempt < retries) {
        await sleep(
          BASE_DELAY_MS * Math.pow(2, attempt) + Math.random() * 500,
        );
      }
    }

    throw lastError;
  }

  /**
   * The chat URL for this request. "auto" is a Substratum feature: sent to
   * Ollama it would fail as an unknown model, so say what to change instead.
   */
  private async chatUrl(): Promise<string> {
    const url = await this.getProviderUrl();
    if (this.model === SUBSTRATUM_AUTO_MODEL && url !== `${this.substratumUrl}/v1/chat/completions`) {
      throw new Error(
        `Model "auto" lets Substratum choose the model, but this request would go to ${url === API_SERVICE ? "one of your API keys" : `Ollama (${url})`}. ` +
          `Enable Substratum (providers.substratum.enabled, or --provider substratum) or set a concrete model.`,
      );
    }
    return url;
  }

  /**
   * Some models refuse `max_tokens` or `temperature` (OpenAI's newer ones do), and
   * no list says which: the error does. What was learnt is kept for this client.
   */
  private async postToService(body: Record<string, unknown>, retries?: number): Promise<Response> {
    const service = this.apiService();
    const model = this.model.slice(service.name.length + 1);
    for (;;) {
      const refused = this.refusedParams.get(this.model) ?? new Set<string>();
      const { max_tokens, temperature, ...rest } = body;
      const request = {
        ...rest,
        model,
        ...(max_tokens === undefined ? {} : { [refused.has("max_tokens") ? "max_completion_tokens" : "max_tokens"]: max_tokens }),
        ...(temperature === undefined || refused.has("temperature") ? {} : { temperature }),
      };
      const response = await this.fetchRetry(service.url, { method: "POST", body: JSON.stringify(request) }, retries, (init) =>
        serviceFetch(service, "/chat/completions", init),
      );
      if (response.status !== 400) return response;

      const text = await response.clone().text();
      const param = ["max_tokens", "temperature"].find((p) => p in request && text.includes(p));
      if (!param) return response;
      this.refusedParams.set(this.model, new Set([...refused, param]));
    }
  }

  private refusedParams = new Map<string, Set<string>>();

  /** max_tokens and temperature, each only when configured. */
  private outputCap(): { max_tokens?: number; temperature?: number } {
    return {
      ...(this.maxTokens ? { max_tokens: this.maxTokens } : {}),
      ...(this.temperature !== undefined ? { temperature: this.temperature } : {}),
    };
  }

  async chat(prompt: string): Promise<string> {
    const url = await this.chatUrl();
    const body = {
      model: this.model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      ...this.outputCap(),
    };
    const response = url === API_SERVICE
      ? await this.postToService(body)
      : await this.fetchRetry(url, { method: "POST", headers: await this.chatHeaders(url), body: JSON.stringify(body) });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data: ChatResponse = await response.json();
    return data.choices[0]?.message?.content || "No response";
  }

  async chatWithTools(
    messages: ChatMessage[],
    tools: ToolSpec[],
  ): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream: false,
      ...this.outputCap(),
    };

    if (tools.length > 0) {
      body.tools = tools;
    }

    try {
      const url = await this.chatUrl();
      let response: Response;
      if (url === API_SERVICE) {
        response = await this.postToService(body);
      } else {
        const headers = await this.chatHeaders(url);
        if (this.subagentRole && url === `${this.substratumUrl}/v1/chat/completions`) {
          headers[SUBAGENT_ROLE_HEADER] = this.subagentRole;
        }
        response = await this.fetchRetry(url, { method: "POST", headers, body: JSON.stringify(body) })
          .catch((error) => this.failUnreachable(error));
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(
          `HTTP ${response.status}: ${text || response.statusText}`,
        );
      }

      const data = (await response.json()) as ChatResponse;
      // With model "auto", the model that answered is Substratum's choice.
      const routed = response.headers.get("x-routed-model");
      if (routed) data.model = routed;
      else if (url === API_SERVICE && data.model) data.model = `${this.model.split("/")[0]}/${data.model}`;
      return data;
    } catch (error) {
      // Report failure to cluster for circuit breaker
      if (this.activeProvider === "ollama" && this.activeNodeName) {
        this.ollamaCluster.reportFailure(this.activeNodeName);
      }

      const providerUrl = this.activeProvider === "custom"
        ? this.model.split("/")[0]
        : this.activeProvider === "ollama"
        ? (this.activeNodeName ? this.ollamaCluster.getStatus().find(n => n.name === this.activeNodeName)?.url : this.substratumUrl) || this.substratumUrl
        : this.substratumUrl;
      const errorMsg = error instanceof PrivacyBlockedError || error instanceof ModelRouteError
        ? error.message
        : !this.providerAvailable && !reachedProvider(error)
        ? `No AI providers available. Configure Substratum or Ollama via 'wabisabi config --wizard'.`
        : formatNetworkError(error, providerUrl);

      return {
        id: "error",
        object: "chat.completion",
        created: Date.now(),
        model: this.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: `Error: ${errorMsg}`,
            },
            finish_reason: "error",
          },
        ],
      };
    }
  }

  async *chatWithToolsStream(
    messages: ChatMessage[],
    tools: ToolSpec[],
  ): AsyncGenerator<StreamDelta, StreamResult> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream: true,
      ...this.outputCap(),
    };

    if (tools.length > 0) {
      body.tools = tools;
    }

    const url = await this.chatUrl();
    const retries = 1; // Only 1 retry for streaming
    const response = url === API_SERVICE
      ? await this.postToService(body, retries)
      : await this.fetchRetry(url, { method: "POST", headers: await this.chatHeaders(url), body: JSON.stringify(body) }, retries).catch((error) => this.failUnreachable(error));

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(
        `HTTP ${response.status}: ${text || response.statusText}`,
      );
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");

    const decoder = new TextDecoder();
    let buffer = "";
    let fullContent = "";
    const toolCallAccumulator = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    let finishReason = "stop";
    let usage: TokenUsage | undefined;
    // Substratum names the model it routed "auto" to; servers also name it per chunk.
    let servedModel = response.headers.get("x-routed-model") || undefined;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data: ")) continue;

          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;

          let chunk: any;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }

          const delta = chunk.choices?.[0]?.delta as
            | StreamDelta
            | undefined;
          const reason = chunk.choices?.[0]?.finish_reason;
          if (reason) finishReason = reason;

          if (!servedModel && typeof chunk.model === "string" && chunk.model) {
            // Written like the ones the user picks, or it would look like another model answered.
            servedModel = url === API_SERVICE ? `${this.model.split("/")[0]}/${chunk.model}` : chunk.model;
          }
          if (chunk.usage) {
            usage = chunk.usage as TokenUsage;
          }

          if (!delta) continue;

          if (delta.content) {
            fullContent += delta.content;
          }

          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              const existing = toolCallAccumulator.get(tc.index);
              if (!existing) {
                toolCallAccumulator.set(tc.index, {
                  id: tc.id || "",
                  name: tc.function?.name || "",
                  arguments: tc.function?.arguments || "",
                });
              } else {
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments)
                  existing.arguments += tc.function.arguments;
              }
            }
          }

          yield delta;
        }
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls: ToolCall[] = [];
    for (const [, tc] of [...toolCallAccumulator.entries()].sort(
      (a, b) => a[0] - b[0],
    )) {
      toolCalls.push({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments },
      });
    }

    return {
      content: fullContent,
      tool_calls: toolCalls,
      finish_reason: finishReason,
      usage,
      servedModel,
    };
  }

  async chatOllama(prompt: string): Promise<string> {
    if (!this.providerChecked) await this.detectProvider();
    if (isLocalOnly(this.privacy)) assertRunsLocally(this.model);
    const node = this.ollamaCluster.getActiveNode();
    const baseUrl = node?.url || "http://localhost:11434";

    const response = await this.fetchRetry(
      `${baseUrl}/api/generate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          prompt,
          stream: false,
        }),
      },
    );

    if (!response.ok) {
      if (node) this.ollamaCluster.reportFailure(node.name);
      throw new Error(`Ollama HTTP ${response.status}`);
    }

    if (node) this.ollamaCluster.reportSuccess(node.name);
    const data = await response.json();
    return data.response || "No response";
  }

  /**
   * Call a Substratum account endpoint (GET, or POST with `post`) with a hard deadline. The deadline is a
   * race, not only the abort: Bun (1.2) does not reject a fetch still stuck
   * connecting to an unreachable host when it is aborted, and `billing` /
   * `account` hung forever. Any failure, the deadline included, is null.
   */
  private async getAccountJson(
    path: string,
    timeoutMs: number,
    post?: { json: unknown; headers?: Record<string, string> },
  ): Promise<{ status: number; body: unknown } | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    const request = (async () => {
      try {
        const headers = { ...(await this.getHeaders()), ...post?.headers };
        const res = await fetch(`${this.substratumUrl}${path}`, {
          signal: controller.signal,
          headers,
          ...(post ? { method: "POST", body: JSON.stringify(post.json) } : {}),
        });
        // The error body too: it carries the server's reason (and for
        // /contribute, the communities to choose from).
        return { status: res.status, body: await res.json().catch(() => null) };
      } catch {
        return null;
      }
    })();
    try {
      return await Promise.race([request, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The account as Substratum reports it (GET /v1/billing). A field it does not
   * send is null, never 0: a made-up zero reads as "nothing left".
   * Any failure, timing out included, is null.
   */
  async getBillingInfo(timeoutMs = 5000): Promise<BillingInfo | null> {
    const res = await this.getAccountJson("/v1/billing", timeoutMs);
    if (!res || res.status < 200 || res.status >= 300) return null;
    return parseBillingInfo(res.body);
  }

  /**
   * Who is logged in, as Substratum reports it (GET /me). That route takes
   * only a login session (Bearer JWT), so an API key alone reads as
   * "unauthorized", which is a different fix from an unreachable server.
   */
  async getAccountProfile(timeoutMs = 5000): Promise<AccountProfile | AccountReadFailure> {
    const res = await this.getAccountJson("/me", timeoutMs);
    if (!res) return "unavailable";
    if (res.status === 401 || res.status === 403) return "unauthorized";
    if (res.status < 200 || res.status >= 300) return "unavailable";
    return parseAccountProfile(res.body);
  }

  /** Where the user can donate (GET /v1/billing/contribute/targets). */
  async getContributeTargets(timeoutMs = 5000): Promise<ContributeTargets | AccountReadFailure> {
    const res = await this.getAccountJson("/v1/billing/contribute/targets", timeoutMs);
    if (!res) return "unavailable";
    if (res.status === 401 || res.status === 403) return "unauthorized";
    if (res.status < 200 || res.status >= 300) return "unavailable";
    const d = (res.body && typeof res.body === "object" ? res.body : {}) as Record<string, unknown>;
    const communities = Array.isArray(d.communities)
      ? d.communities.filter(
          (c): c is { id: string; name: string } =>
            !!c && typeof c === "object" && typeof (c as any).id === "string" && typeof (c as any).name === "string",
        )
      : [];
    const def = typeof d.defaultCommunityId === "string" ? d.defaultCommunityId : null;
    return { communities, defaultCommunityId: def };
  }

  /**
   * Donate prepaid credit (POST /v1/billing/contribute, D77). The caller keeps
   * `idempotencyKey` and reuses it to retry an "unknown" outcome.
   */
  async contribute(req: ContributeRequest, idempotencyKey: string, timeoutMs = 15000): Promise<ContributeResult> {
    const res = await this.getAccountJson("/v1/billing/contribute", timeoutMs, {
      json: req,
      headers: { "Idempotency-Key": idempotencyKey },
    });
    if (!res) return { kind: "unknown" };
    const d = (res.body && typeof res.body === "object" ? res.body : {}) as Record<string, any>;
    if (res.status >= 200 && res.status < 300 && typeof d.donation?.id === "string") {
      return {
        kind: "done",
        donationId: d.donation.id,
        amountCents: typeof d.donation.amountCents === "number" ? d.donation.amountCents : req.amountCents,
        replayed: d.replayed === true,
      };
    }
    // A 2xx we cannot read probably did go through: unknown, never "failed".
    if (res.status >= 200 && res.status < 300) return { kind: "unknown" };
    // A 5xx without a reason from Substratum may come from a proxy after the
    // charge: unknown, not failed. A 502 with a reason is the gateway's own answer.
    if (res.status >= 500 && typeof d.error !== "string") return { kind: "unknown" };
    return {
      kind: "rejected",
      status: res.status,
      message: typeof d.error === "string" ? d.error : `HTTP ${res.status}`,
    };
  }

  async listModels(): Promise<string[]> {
    const providers = await this.getProviderStatus();
    const models: string[] = [];

    for (const provider of providers) {
      if (provider.available && provider.models) {
        models.push(...provider.models);
      }
    }

    return models.length > 0 ? [...new Set(models)] : [this.model];
  }

  // ── Substratum v1 surfaces (soul / karma / agents) ─────────────
  //
  // These hit the Substratum gateway's PG-persisted services. The CLI agents
  // (BUILD / PLAN / SEARCH) run LOCALLY against the configured LLM provider;
  // these endpoints exist so the CLI can show karma stats, persist memories
  // across devices, and discover the server-defined agent personas if/when a
  // remote-execution flow lands. Each method swallows non-2xx as null so
  // calling code can treat "Substratum unavailable" as "no data".

  private async substratumFetch<T>(
    pathSuffix: string,
    init: RequestInit & { signalTimeoutMs?: number } = {},
  ): Promise<T | null> {
    const sources = currentRoute()?.sources;
    if (isLocalOnly(this.privacy) || (sources && !sources.includes("substratum"))) return null;
    try {
      const headers = await this.getHeaders();
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        init.signalTimeoutMs ?? 5000,
      );
      const res = await fetch(`${this.substratumUrl}${pathSuffix}`, {
        ...init,
        headers: { ...headers, ...(init.headers as any) },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  /** Soul: list this user's memories (most recent first). */
  async soulList(
    limit = 100,
  ): Promise<{ memories: any[]; count: number } | null> {
    return this.substratumFetch(`/v1/soul?limit=${limit}`);
  }

  /** Soul: persist a memory. */
  async soulRemember(input: {
    content: string;
    type?: string;
    importance?: number;
    tags?: string[];
    metadata?: Record<string, unknown>;
    sessionId?: string;
    expiresAt?: string;
  }): Promise<{ memoryId: string } | null> {
    return this.substratumFetch(`/v1/soul/remember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }

  /** Soul: full-text + tag search within this user's memories. */
  async soulSearch(
    query: string,
    limit = 10,
  ): Promise<{ results: any[]; count: number } | null> {
    const qs = new URLSearchParams({ q: query, limit: String(limit) });
    return this.substratumFetch(`/v1/soul/search?${qs}`);
  }

  /** Soul: delete a memory by id (only the owner can). */
  async soulDelete(memoryId: string): Promise<{ success: boolean } | null> {
    return this.substratumFetch(`/v1/soul/${encodeURIComponent(memoryId)}`, {
      method: "DELETE",
    });
  }

  /** Karma: current user's score. Auto-initializes the row on first call. */
  async karmaGet(): Promise<any | null> {
    return this.substratumFetch(`/v1/karma`);
  }

  /** Karma: award points to self (or to another user if caller is admin/root). */
  async karmaAdd(input: {
    action: string;
    description?: string;
    metadata?: Record<string, unknown>;
    targetUserId?: string;
  }): Promise<any | null> {
    return this.substratumFetch(`/v1/karma/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }

  /** Karma: recent contribution history for the caller. */
  async karmaHistory(
    limit = 50,
  ): Promise<{ history: any[]; count: number } | null> {
    return this.substratumFetch(`/v1/karma/history?limit=${limit}`);
  }

  /** Karma: top-N by score. */
  async karmaLeaderboard(
    limit = 10,
  ): Promise<{ topUsers: any[]; count: number } | null> {
    return this.substratumFetch(`/v1/karma/leaderboard?limit=${limit}`);
  }

  /** Agents: list the server-defined personas (build / plan / search). */
  async agentsList(): Promise<{ agents: any[]; count: number } | null> {
    return this.substratumFetch(`/v1/agents`);
  }

  /**
   * Agents: dispatch a task to a server-defined persona. Returns the
   * orchestrator's response inline. The CLI's local agents remain the primary
   * surface — this method is here for cases where you want to delegate a task
   * to the cluster without paying the local round-trip (CI, batch, mobile).
   */
  async agentRun(
    agentId: string,
    payload: { task: string; context?: string; model?: string; max_tokens?: number; temperature?: number },
  ): Promise<{
    success: boolean;
    sessionId: string;
    agentId: string;
    result: string;
    finishReason: string;
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  } | null> {
    return this.substratumFetch(
      `/v1/agents/${encodeURIComponent(agentId)}/run`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signalTimeoutMs: 60_000,
      },
    );
  }
}
