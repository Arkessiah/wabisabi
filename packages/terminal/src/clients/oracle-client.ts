/**
 * Client for Substratum's Oracle (POST /v1/oracle): one question, several
 * models, one reasoned answer, with each model's tokens and cost.
 *
 * Kept apart from ApiClient on purpose: the Oracle is not a chat model (no
 * tools, no history) and a run takes minutes, so it needs its own long-lived
 * streaming request instead of the 5 s substratumFetch.
 */
import chalk from "chalk";
import { authManager } from "../auth/index.js";
import { configManager } from "../config/index.js";
import { resolveSubstratumUrl } from "../onboarding.js";
import { tr } from "../services/language.js";
import { currentRoute } from "../services/model-route.js";
import { isLocalOnly, PrivacyBlockedError } from "../services/privacy-gate.js";

export interface OracleUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface OracleModelRun {
  model: string;
  role: "reference" | "aggregator";
  ok: boolean;
  /** Stopped at its output cap: the answer is incomplete. */
  truncated?: boolean;
  content?: string;
  error?: string;
  latency_ms: number;
  usage: OracleUsage;
  /** Cents charged; null when the server does not bill. */
  cost_cents: number | null;
}

export interface OracleAnswer {
  aggregator: string;
  content?: string;
  error?: { message: string; code: string };
  models: OracleModelRun[];
  usage: OracleUsage & { cost_cents: number | null };
}

export type OracleEvent =
  | { type: "start"; models: string[]; aggregator: string }
  | { type: "model"; run: OracleModelRun };

export interface AskOracleOptions {
  models?: string[];
  aggregator?: string;
  maxTokens?: number;
  /** Whole-run limit. The server gives each model 2 minutes. */
  timeoutMs?: number;
  /** Limit to reach the server and get its first answer. */
  connectTimeoutMs?: number;
  signal?: AbortSignal;
}

export class OracleError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    /** Present when the run happened but produced no answer (tokens were spent). */
    readonly answer?: OracleAnswer,
  ) {
    super(message);
  }
}

async function authHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const auth = await authManager.getAuthHeaders();
  if (Object.keys(auth).length > 0) {
    Object.assign(headers, auth);
  } else {
    const key = process.env.WABISABI_API_KEY || configManager.getProviders().substratum.apiKey;
    if (key) headers["Authorization"] = `Bearer ${key}`;
  }
  const sessionId = authManager.getSessionId();
  if (sessionId) headers["X-Session-ID"] = sessionId;
  return headers;
}

/** Split an SSE body into { event, data } records. */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
    if (done) return;
  }
}

/**
 * Ask the Oracle. Progress arrives through `onEvent`; the promise resolves to
 * the reasoned answer or rejects with OracleError.
 */
export async function askOracle(
  question: string,
  opts: AskOracleOptions = {},
  onEvent?: (e: OracleEvent) => void,
): Promise<OracleAnswer> {
  if (isLocalOnly()) {
    throw new OracleError(new PrivacyBlockedError("the Oracle cannot be asked: it runs on Substratum").message);
  }

  const sources = currentRoute()?.sources;
  if (sources && !sources.includes("substratum")) {
    throw new OracleError(tr(
      "El Oracle funciona en Substratum, y no está marcado en esta sesión (/sources).",
      "The Oracle runs on Substratum, and Substratum is not enabled in this session (/sources).",
    ));
  }

  const controller = new AbortController();
  opts.signal?.addEventListener("abort", () => controller.abort(), { once: true });

  // Deadlines are a race, not only the abort: Bun (1.2) does not reject a
  // fetch still connecting to an unreachable host when it is aborted, and
  // the command would hang. The run as a whole races the same way.
  const deadline = (ms: number, message: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new OracleError(message));
      }, ms);
    });
    promise.catch(() => {});
    return { promise, cancel: () => clearTimeout(timer) };
  };
  const total = deadline(opts.timeoutMs ?? 10 * 60_000, "The Oracle took too long and the request was cancelled.");
  try {
    return await Promise.race([run(), total.promise]);
  } finally {
    total.cancel();
  }

  async function run(): Promise<OracleAnswer> {
    const url = resolveSubstratumUrl();
    if (!url) throw new OracleError("No Substratum address is set. Set it with `wabisabi login`.");
    const connect = deadline(opts.connectTimeoutMs ?? 15_000, `Could not reach Substratum at ${url} (no answer in time).`);
    let res: Response;
    try {
      const request = fetch(`${url}/v1/oracle`, {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({
          question,
          ...(opts.models?.length ? { models: opts.models } : {}),
          ...(opts.aggregator ? { aggregator: opts.aggregator } : {}),
          ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
          stream: true,
        }),
        signal: controller.signal,
      });
      res = await Promise.race([request, connect.promise]);
    } catch (e) {
      if (e instanceof OracleError) throw e;
      throw new OracleError(
        controller.signal.aborted ? "Cancelled." : `Could not reach Substratum: ${(e as Error).message}`,
      );
    } finally {
      // Connected (or failed): the run is now bound only by the total deadline.
      connect.cancel();
    }

    if (!res.ok || !res.body) {
      let message = `Substratum answered ${res.status}`;
      let code: string | undefined;
      try {
        const json = (await res.json()) as { error?: { message?: string; code?: string } };
        if (json.error?.message) message = json.error.message;
        code = json.error?.code;
      } catch {
        // not JSON
      }
      if (res.status === 404) message = "This Substratum server has no Oracle yet (update the gateway).";
      throw new OracleError(message, res.status, code);
    }

    for await (const { event, data } of readSse(res.body)) {
      if (data === "[DONE]") break;
      let payload: any;
      try {
        payload = JSON.parse(data);
      } catch {
        continue;
      }
      if (event === "start") onEvent?.({ type: "start", models: payload.models, aggregator: payload.aggregator });
      else if (event === "model") onEvent?.({ type: "model", run: payload });
      else if (event === "answer") return payload as OracleAnswer;
      else if (event === "error") {
        const answer = payload?.models ? (payload as OracleAnswer) : undefined;
        throw new OracleError(payload?.error?.message || "The Oracle failed.", undefined, payload?.error?.code, answer);
      }
    }
    throw new OracleError("The connection closed before the Oracle answered.");
  }
}

// ── Formatting ────────────────────────────────────────────────

export function formatCost(cents: number | null): string {
  if (cents === null) return "—";
  return `$${(cents / 100).toFixed(4)}`;
}

/** One progress line for a finished model. */
export function formatProgress(run: OracleModelRun): string {
  const secs = (run.latency_ms / 1000).toFixed(1);
  const what = run.role === "aggregator" ? "synthesis" : "answer";
  const cut = run.truncated ? ", cut off at its limit" : "";
  return run.ok
    ? chalk.dim(`  ✓ ${run.model} ${what} (${secs}s, ${run.usage.total_tokens} tokens${cut})`)
    : chalk.yellow(`  ✗ ${run.model}: ${run.error ?? "failed"}`);
}

/** Token and cost table, one row per model plus the total. */
export function formatUsageTable(answer: Pick<OracleAnswer, "models" | "usage">): string {
  const rows = answer.models.map((m) => [
    m.model + (m.role === "aggregator" ? " (synthesis)" : ""),
    String(m.usage.prompt_tokens),
    String(m.usage.completion_tokens),
    formatCost(m.cost_cents),
    m.ok ? (m.truncated ? "ok (cut off)" : "ok") : "failed",
  ]);
  const total = [
    "Total",
    String(answer.usage.prompt_tokens),
    String(answer.usage.completion_tokens),
    formatCost(answer.usage.cost_cents),
    "",
  ];
  const header = ["Model", "In", "Out", "Cost", ""];
  const all = [header, ...rows, total];
  const widths = header.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  const line = (r: string[]) =>
    "  " + r.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  ").trimEnd();
  return [
    chalk.bold(line(header)),
    ...rows.map(line),
    chalk.dim("  " + "-".repeat(widths.reduce((a, b) => a + b + 2, -2))),
    chalk.bold(line(total)),
  ].join("\n");
}

/** The full answer: synthesis, optionally each model's answer, then the usage table. */
export function formatOracleAnswer(answer: OracleAnswer, opts: { detail?: boolean } = {}): string {
  const out: string[] = [];
  if (answer.content) out.push(answer.content.trim(), "");
  if (opts.detail) {
    for (const m of answer.models) {
      if (m.role !== "reference" || !m.content) continue;
      out.push(chalk.bold(`── ${m.model} ──`), m.content.trim(), "");
    }
  }
  out.push(formatUsageTable(answer));
  return out.join("\n");
}
