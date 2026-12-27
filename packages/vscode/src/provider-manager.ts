/**
 * Provider Manager
 *
 * Detects available LLM providers (Ollama / Substratum) and resolves
 * connection details based on the user's configured strategy.
 * Reads auth tokens from ~/.wabisabi/auth.json (encrypted).
 */

import type { WabiSabiConfig } from "./config";
import { readStoredAuth, jwtExp } from "./auth-store";
import { getFreshToken } from "./token-refresh";

// ── Types ────────────────────────────────────────────────────────

export type ProviderType = "ollama" | "substratum";

export interface ResolvedProvider {
  type: ProviderType;
  baseUrl: string;
  apiKey?: string;
  bearerToken?: string;
  /** Substratum logins: the current token, refreshed when it nears expiry. */
  tokenProvider?: (force: boolean) => Promise<string | undefined>;
  /** Why Substratum was not used although the strategy allows it. */
  skipped?: string;
}

// ── ProviderManager ──────────────────────────────────────────────

export class ProviderManager {
  /** @param freshToken Injectable so tests never send the user's real session anywhere. */
  constructor(
    private config: WabiSabiConfig,
    private freshToken: (url: string, force?: boolean) => Promise<string | undefined> = getFreshToken,
  ) {}

  /**
   * Resolve the best available provider based on strategy.
   */
  async resolve(): Promise<ResolvedProvider> {
    const strategy = this.config.strategy;
    const auth = this.readAuthToken();

    // Cloud-first strategies
    if (strategy === "cloud" || strategy === "hybrid-cloud-first") {
      let skipped = "no login in ~/.wabisabi/auth.json and providers.substratum.enabled is not true in ~/.wabisabi/config.jsonc";
      if (this.config.substratumEnabled || auth.bearerToken) {
        const probe = await this.probeSubstratum(auth);
        if (probe.ok) {
          return this.substratum(auth);
        }
        skipped = `${this.config.substratumUrl} did not accept us (${probe.detail})`;
      }
      // Fallback to Ollama
      const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
      if (ollamaOk) {
        return { type: "ollama", baseUrl: this.config.ollamaUrl, skipped };
      }
      // Neither answers. Going on to Substratum would only fail later with a
      // bare "Cannot reach"; say what is down and what to start instead.
      throw new Error(
        `Neither provider is available. Substratum: ${skipped}. Ollama is not running at ${this.config.ollamaUrl}: ` +
          `start your local model (ollama serve) and send the message again.`,
      );
    }

    // Local-first strategies (default)
    if (strategy === "local" || strategy === "hybrid-local-first" || strategy === "cluster" || strategy === "hybrid-full") {
      const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
      if (ollamaOk) {
        return { type: "ollama", baseUrl: this.config.ollamaUrl };
      }
      // Fallback to Substratum (unless pure local)
      if (strategy !== "local") {
        if (this.config.substratumEnabled || auth.bearerToken) {
          return this.substratum(auth);
        }
      }
    }

    // Cluster-cloud
    if (strategy === "cluster-cloud") {
      const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
      if (ollamaOk) {
        return { type: "ollama", baseUrl: this.config.ollamaUrl };
      }
      return this.substratum(auth);
    }

    // Last resort: try Ollama then Substratum
    const ollamaOk = await this.checkOllama(this.config.ollamaUrl);
    if (ollamaOk) {
      return { type: "ollama", baseUrl: this.config.ollamaUrl };
    }

    return this.substratum(auth);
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
   * Oracle), where falling back to Ollama would make no sense.
   */
  substratumProvider(): ResolvedProvider {
    return this.substratum(this.readAuthToken());
  }

  private substratum(auth: { apiKey?: string; bearerToken?: string }): ResolvedProvider {
    const url = this.config.substratumUrl;
    return {
      type: "substratum",
      baseUrl: url,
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

  /** checkSubstratum, plus what failed, for the user to see. */
  private async probeSubstratum(
    auth: { apiKey?: string; bearerToken?: string },
  ): Promise<{ ok: boolean; detail: string }> {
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
      return { ok: status === 200, detail: status ? `/me answered HTTP ${status}` : "/me unreachable" };
    }
    const headers: Record<string, string> = auth.bearerToken
      ? { Authorization: `Bearer ${auth.bearerToken}` }
      : auth.apiKey
        ? { "X-API-Key": auth.apiKey }
        : {};
    const status = await get("/v1/models", headers);
    return { ok: status === 200, detail: status ? `/v1/models answered HTTP ${status}` : "unreachable" };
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
