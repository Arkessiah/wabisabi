/**
 * LLM Client - OpenAI-compatible HTTP streaming client
 *
 * Port of terminal's ApiClient.chatWithToolsStream() for Node.js.
 * Works with both Ollama and Substratum (both expose /v1/chat/completions).
 */

import { PrivacyBlockedError, type PrivacyGuard } from "./privacy";

// ── Types ────────────────────────────────────────────────────────

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface StreamDelta {
  content?: string;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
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
  /** The model that answered, as the server reports it (may differ from the one asked for). */
  servedModel?: string;
}

export interface LLMClientOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  bearerToken?: string;
  /**
   * Called before every request for the current bearer token, so a long VS
   * Code session keeps working when the token is refreshed. `force` asks for
   * a refresh after the server answered 401. Takes precedence over bearerToken.
   */
  tokenProvider?: (force: boolean) => Promise<string | undefined>;
  /** From the resolved provider. Every client in the extension passes it (see privacy.test.ts). */
  guard?: PrivacyGuard;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** Sent with every request; a subagent's role header (never auth: that is set below). */
  extraHeaders?: Record<string, string>;
}

// ── LLMClient ────────────────────────────────────────────────────

/** The server answered, with an error status. */
export class HttpStatusError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class LLMClient {
  private baseUrl: string;
  private model: string;
  private apiKey?: string;
  private bearerToken?: string;
  private tokenProvider?: (force: boolean) => Promise<string | undefined>;
  private guard?: PrivacyGuard;
  private temperature: number;
  private maxTokens: number;
  private timeoutMs: number;
  private extraHeaders: Record<string, string>;

  constructor(opts: LLMClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.model = opts.model;
    this.apiKey = opts.apiKey;
    this.bearerToken = opts.bearerToken;
    this.tokenProvider = opts.tokenProvider;
    this.guard = opts.guard;
    this.temperature = opts.temperature ?? 0.7;
    this.maxTokens = opts.maxTokens ?? 4096;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.extraHeaders = opts.extraHeaders ?? {};
  }

  get modelName(): string {
    return this.model;
  }

  setModel(model: string): void {
    this.model = model;
  }

  private async getHeaders(forceRefresh = false): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      ...this.extraHeaders,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    const bearer = this.tokenProvider ? await this.tokenProvider(forceRefresh) : this.bearerToken;
    if (bearer) {
      headers["Authorization"] = `Bearer ${bearer}`;
    } else if (this.apiKey) {
      headers["X-API-Key"] = this.apiKey;
    }
    return headers;
  }

  /**
   * fetch with the auth headers. On a 401 with a token provider, refreshes the
   * token once and repeats the request: nothing has been streamed yet, so the
   * retry is safe.
   */
  private async authedFetch(url: string, init: RequestInit, model?: string): Promise<Response> {
    // Before the headers: getting them can refresh the session at Substratum.
    this.guard?.(model);
    const first = await fetch(url, { ...init, headers: await this.getHeaders() });
    if (first.status !== 401 || !this.tokenProvider) return first;
    await first.body?.cancel().catch(() => {});
    return fetch(url, { ...init, headers: await this.getHeaders(true) });
  }

  /**
   * POST JSON to another endpoint of the same server (e.g. /v1/oracle), with
   * the same auth and the same one-time retry on 401.
   */
  async post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    return this.authedFetch(`${this.baseUrl}${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
  }

  /** Model ids the provider serves (GET /v1/models). Throws when it cannot say. */
  async fetchModels(timeoutMs = 5000): Promise<string[]> {
    const res = await this.authedFetch(`${this.baseUrl}/v1/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new HttpStatusError(`${this.baseUrl}/v1/models answered HTTP ${res.status}`, res.status);
    const data = (await res.json()) as { data?: Array<{ id?: unknown }> };
    return (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  }

  /** fetchModels, but empty when the provider cannot say. */
  async listModels(timeoutMs = 5000): Promise<string[]> {
    return this.fetchModels(timeoutMs).catch(() => []);
  }

  /**
   * Health check - GET /v1/models with timeout.
   */
  async checkHealth(timeoutMs = 3000): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await this.authedFetch(`${this.baseUrl}/v1/models`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Core streaming method - async generator.
   * Port of terminal's chatWithToolsStream (api-client.ts:503-630).
   */
  async *streamChat(
    messages: ChatMessage[],
    tools?: ToolSpec[],
    signal?: AbortSignal,
  ): AsyncGenerator<StreamDelta, StreamResult> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream: true,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
    };

    if (tools && tools.length > 0) {
      body.tools = tools;
    }

    const url = `${this.baseUrl}/v1/chat/completions`;

    // Timeout via AbortController
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);

    // Combine external signal with timeout
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    let response: Response;
    try {
      response = await this.authedFetch(url, {
        method: "POST",
        body: JSON.stringify(body),
        signal: combinedSignal,
      }, this.model);
    } catch (err: any) {
      clearTimeout(timer);
      if (err instanceof PrivacyBlockedError) throw err;
      if (err.name === "AbortError") {
        throw new Error("Request aborted");
      }
      throw new Error(`Connection failed: ${err.message}`);
    }

    if (!response.ok) {
      clearTimeout(timer);
      const text = await response.text().catch(() => "");
      throw new Error(`HTTP ${response.status}: ${text || response.statusText}`);
    }

    const reader = (response.body as ReadableStream<Uint8Array>)?.getReader();
    if (!reader) {
      clearTimeout(timer);
      throw new Error("No response body");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let fullContent = "";
    const toolCallAccumulator = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    let finishReason = "stop";
    let usage: TokenUsage | undefined;
    // Substratum names the model it routed to; every OpenAI-compatible server
    // also names it in each chunk.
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

          const delta = chunk.choices?.[0]?.delta as StreamDelta | undefined;
          const reason = chunk.choices?.[0]?.finish_reason;
          if (reason) finishReason = reason;

          if (chunk.usage) {
            usage = chunk.usage as TokenUsage;
          }
          if (!servedModel && typeof chunk.model === "string" && chunk.model) {
            servedModel = chunk.model;
          }

          if (!delta) continue;

          // Accumulate content
          if (delta.content) {
            fullContent += delta.content;
          }

          // Accumulate tool calls (streamed in fragments)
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
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              }
            }
          }

          yield delta;
        }
      }
    } finally {
      reader.releaseLock();
      clearTimeout(timer);
    }

    // Build final tool calls array
    const toolCalls: ToolCall[] = [];
    for (const [, tc] of [...toolCallAccumulator.entries()].sort((a, b) => a[0] - b[0])) {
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

  /**
   * Non-streaming fallback.
   */
  async chat(messages: ChatMessage[], tools?: ToolSpec[]): Promise<StreamResult> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream: false,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
    };

    if (tools && tools.length > 0) {
      body.tools = tools;
    }

    const response = await this.authedFetch(`${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify(body),
    }, this.model);

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`HTTP ${response.status}: ${text || response.statusText}`);
    }

    const data = (await response.json()) as any;
    const choice = data.choices?.[0];

    return {
      content: choice?.message?.content || "",
      tool_calls: choice?.message?.tool_calls || [],
      finish_reason: choice?.finish_reason || "stop",
      usage: data.usage,
    };
  }
}
