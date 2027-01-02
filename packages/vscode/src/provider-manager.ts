/**
 * Provider Manager
 *
 * Detects available LLM providers (Ollama / Substratum) and resolves
 * connection details based on the user's configured strategy.
 * Reads auth tokens from ~/.wabisabi/auth.json (encrypted).
 */

import type { WabiSabiConfig } from "./config";
import { readStoredAuth, jwtExp } from "./auth-store";
import { getFreshToken, lastRefreshFailure } from "./token-refresh";
import { LOCAL_STRATEGY, PrivacyBlockedError, runsInOllamaCloud, type PrivacyGuard } from "./privacy";

// ── Types ────────────────────────────────────────────────────────

export type ProviderType = "ollama" | "substratum";

/** Why Substratum cannot be used, when the strategy asks for it first. */
export interface SubstratumProblem {
  /** "rejected": it answers, but not to this session or key. */
  kind: "signed-out" | "rejected" | "server-error" | "unreachable";
  detail: string;
}

/** Neither provider answers. */
export class NoProviderError extends Error {
  constructor(message: string, readonly problem: SubstratumProblem) {
    super(message);
  }
}

/** @param status HTTP status, 0 when there was no answer. */
export function problemFromStatus(status: number, detail: string): SubstratumProblem {
  if (status === 0) return { kind: "unreachable", detail };
  return { kind: status === 401 || status === 403 ? "rejected" : "server-error", detail };
}

export interface ResolvedProvider {
  type: ProviderType;
  baseUrl: string;
  apiKey?: string;
  bearerToken?: string;
  /** Substratum logins: the current token, refreshed when it nears expiry. */
  tokenProvider?: (force: boolean) => Promise<string | undefined>;
  /** Checked before every request: the level can change while a client is alive. */
  guard: PrivacyGuard;
  /** Why Substratum was not used although the strategy allows it. */
  skipped?: string;
  /** The same, for the Models view. Not set when privacy is the reason. */
  problem?: SubstratumProblem;
  /** Under "local": the Ollama this workspace names, not used because it is on another machine. */
  ignoredOllamaUrl?: string;
}

// ── ProviderManager ──────────────────────────────────────────────

const NO_SUBSTRATUM_URL = "no Substratum address set (wabisabi.substratumUrl, or sign in)";

export class ProviderManager {
  /** @param freshToken Injectable so tests never send the user's real session anywhere. */
  constructor(
    private config: WabiSabiConfig,
    private freshToken: (url: string, force?: boolean) => Promise<string | undefined> = getFreshToken,
    private refreshFailure: () => number | undefined = lastRefreshFailure,
  ) {}

  /**
   * Resolve the best available provider based on strategy.
   */
  async resolve(): Promise<ResolvedProvider> {
    const strategy = this.config.strategy;
    if (this.config.isLocalOnly()) return this.resolveLocalOnly(strategy);
    if (strategy === "local") return this.resolveLocalStrategy();
    const auth = this.readAuthToken();

    // Cloud-first strategies
    if (strategy === "cloud" || strategy === "hybrid-cloud-first") {
      let skipped = "no login in ~/.wabisabi/auth.json and providers.substratum.enabled is not true in ~/.wabisabi/config.jsonc";
      let problem: SubstratumProblem = { kind: "signed-out", detail: skipped };
      if (!this.config.substratumUrl) {
        skipped = NO_SUBSTRATUM_URL;
        problem = { kind: "signed-out", detail: skipped };
      } else if (this.config.substratumEnabled || auth.bearerToken) {
        const probe = await this.probeSubstratum(auth);
        if (probe.ok) {
          return this.substratum(auth);
        }
        skipped = `${this.config.substratumUrl} did not accept us (${probe.detail})`;
        const noCredentials = !auth.bearerToken && !auth.apiKey;
        problem = problemFromStatus(probe.status, skipped);
        if (problem.kind === "rejected" && noCredentials) problem.kind = "signed-out";
      }
      // Fallback to Ollama
      const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
      if (ollamaOk) {
        return { ...this.ollama(this.config.ollamaUrl, skipped), problem };
      }
      // Neither answers. Going on to Substratum would only fail later with a
      // bare "Cannot reach"; say what is down and what to start instead.
      throw new NoProviderError(
        `Neither provider is available. Substratum: ${skipped}. Ollama is not running at ${this.config.ollamaUrl}: ` +
          `start your local model (ollama serve) and send the message again.`,
        problem,
      );
    }

    // Local-first strategies (default)
    if (strategy === "hybrid-local-first" || strategy === "cluster" || strategy === "hybrid-full") {
      const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
      if (ollamaOk) {
        return this.ollama(this.config.ollamaUrl);
      }
      // Fallback to Substratum
      if (this.config.substratumUrl && (this.config.substratumEnabled || auth.bearerToken)) {
        return this.substratum(auth);
      }
    }

    // Cluster-cloud
    if (strategy === "cluster-cloud") {
      const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
      if (ollamaOk) {
        return this.ollama(this.config.ollamaUrl);
      }
      return this.substratum(auth);
    }

    // Last resort: try Ollama then Substratum
    const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
    if (ollamaOk) {
      return this.ollama(this.config.ollamaUrl);
    }

    return this.substratum(auth);
  }

  /** The "local" strategy is offered as "Ollama only": without Ollama it is an error. */
  private async resolveLocalStrategy(): Promise<ResolvedProvider> {
    const url = this.config.ollamaUrl;
    if (await this.checkOllama(url)) return this.ollama(url);
    throw new PrivacyBlockedError(
      `only Ollama can answer, and it is not running at ${url}. Start it (ollama serve) or change the strategy`,
      LOCAL_STRATEGY,
    );
  }

  /** Under "local" there is no fallback: Ollama or an error, and Substratum is not even probed. */
  private async resolveLocalOnly(strategy: string): Promise<ResolvedProvider> {
    const url = this.config.trustedOllamaUrl;
    const configured = this.config.ollamaUrl;
    const ignoredOllamaUrl = configured !== url ? configured : undefined;
    if (!(await this.checkOllama(url))) {
      const ignored = ignoredOllamaUrl ? ` (${ignoredOllamaUrl} is ignored: only this workspace sets it)` : "";
      throw new PrivacyBlockedError(`only Ollama can answer, and it is not running at ${url}${ignored}`);
    }
    const cloudFirst = strategy === "cloud" || strategy === "hybrid-cloud-first";
    return { ...this.ollama(url, cloudFirst ? 'privacy is "local"' : undefined), ignoredOllamaUrl };
  }

  private ollama(baseUrl: string, skipped?: string): ResolvedProvider {
    return { type: "ollama", baseUrl, guard: this.guardFor("ollama", baseUrl), ...(skipped ? { skipped } : {}) };
  }

  private guardFor(type: ProviderType, baseUrl: string): PrivacyGuard {
    return (model) => {
      if (!this.config.isLocalOnly()) return;
      if (type !== "ollama") throw new PrivacyBlockedError("nothing can be sent to Substratum");
      if (baseUrl !== this.config.trustedOllamaUrl) {
        throw new PrivacyBlockedError(`${baseUrl} cannot be used: it is not the Ollama in your own settings`);
      }
      if (model && runsInOllamaCloud(model)) {
        throw new PrivacyBlockedError(`the model "${model}" cannot be used: Ollama runs it in its cloud`);
      }
    };
  }

  private async checkOllama(url: string): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${url}/v1/models`, { signal: controller.signal });
      clearTimeout(timer);
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Substratum whatever the strategy: for features that only it offers (the
   * Oracle), where falling back to Ollama would make no sense. The "local" privacy
   * level still applies.
   */
  substratumProvider(): ResolvedProvider {
    return this.substratum(this.readAuthToken(), this.guardFor("substratum", this.config.substratumUrl));
  }

  /** The strategy can change to "local" while a chat is connected here. */
  private chatGuard(url: string): PrivacyGuard {
    const guard = this.guardFor("substratum", url);
    return (model) => {
      guard(model);
      if (this.config.strategy === "local") {
        throw new PrivacyBlockedError("the chat cannot use Substratum", LOCAL_STRATEGY);
      }
    };
  }

  private substratum(
    auth: { apiKey?: string; bearerToken?: string },
    guard = this.chatGuard(this.config.substratumUrl),
  ): ResolvedProvider {
    const url = this.config.substratumUrl;
    if (!url) {
      throw new NoProviderError(
        `There is ${NO_SUBSTRATUM_URL}. To use local models instead, start Ollama (ollama serve).`,
        { kind: "signed-out", detail: NO_SUBSTRATUM_URL },
      );
    }
    return {
      type: "substratum",
      baseUrl: url,
      guard,
      ...auth,
      tokenProvider: auth.bearerToken ? (force) => this.freshToken(url, force) : undefined,
    };
  }

  /**
   * Whether Substratum is up and will accept us. /v1/models answers without
   * a token, so a login (a JWT) is checked against /me: an expired or revoked
   * token must fail here, not later in the chat. /me only verifies JWTs, so a
   * pasted API key is checked as before, against /v1/models.
   */
  private async checkSubstratum(auth: { apiKey?: string; bearerToken?: string }): Promise<boolean> {
    return (await this.probeSubstratum(auth)).ok;
  }

  /** checkSubstratum, plus what failed, for the user to see. `status` 0: no answer. */
  private async probeSubstratum(
    auth: { apiKey?: string; bearerToken?: string },
  ): Promise<{ ok: boolean; status: number; detail: string }> {
    const url = this.config.substratumUrl.replace(/\/$/, "");
    const get = async (path: string, headers: Record<string, string>) => {
      try {
        const res = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(3000) });
        return res.status;
      } catch {
        return 0;
      }
    };
    if (auth.bearerToken && jwtExp(auth.bearerToken) !== undefined) {
      let token = await this.freshToken(url);
      let status = await get("/me", { Authorization: `Bearer ${token}` });
      if (status === 401) {
        token = await this.freshToken(url, true);
        status = await get("/me", { Authorization: `Bearer ${token}` });
      }
      const renewal = this.refreshFailure();
      if (status === 401 && renewal !== undefined && renewal !== 401) {
        // The session is not over: the server could not renew it. Signing in
        // again is not the cure, so report that failure and not the 401.
        const answer = renewal ? `answered HTTP ${renewal}` : "did not answer";
        return { ok: false, status: renewal, detail: `the session expired and /auth/refresh ${answer}` };
      }
      return { ok: status === 200, status, detail: status ? `/me answered HTTP ${status}` : "/me unreachable" };
    }
    const headers: Record<string, string> = auth.bearerToken
      ? { Authorization: `Bearer ${auth.bearerToken}` }
      : auth.apiKey
        ? { "X-API-Key": auth.apiKey }
        : {};
    const status = await get("/v1/models", headers);
    return { ok: status === 200, status, detail: status ? `/v1/models answered HTTP ${status}` : "unreachable" };
  }

  private readAuthToken(): { apiKey?: string; bearerToken?: string } {
    // Check env vars first
    const envKey = process.env.WABISABI_API_KEY || process.env.SUBSTRATUM_API_KEY;
    if (envKey) return { apiKey: envKey };

    const stored = readStoredAuth();
    if (stored?.accessToken) return { bearerToken: stored.accessToken };
    return {};
  }
}
