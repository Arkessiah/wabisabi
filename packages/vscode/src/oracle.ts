/**
 * "WabiSabi: Ask the Oracle": one question to several models through
 * Substratum (POST /v1/oracle), one reasoned answer, and what each model
 * spent. The Oracle only exists on Substratum, so this ignores the
 * Ollama-first strategies.
 */

import { PrivacyBlockedError } from "./privacy";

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

export class OracleError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** Present when the run happened but produced no answer (tokens were spent). */
    readonly answer?: OracleAnswer,
  ) {
    super(message);
  }
}

/** The part of LLMClient the Oracle needs. */
export interface OracleTransport {
  post(path: string, body: unknown, signal?: AbortSignal): Promise<Response>;
}

async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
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

export async function askOracle(
  transport: OracleTransport,
  question: string,
  onEvent?: (e: OracleEvent) => void,
  signal?: AbortSignal,
): Promise<OracleAnswer> {
  let res: Response;
  try {
    res = await transport.post("/v1/oracle", { question, stream: true }, signal);
  } catch (e) {
    if (e instanceof PrivacyBlockedError) throw new OracleError(e.message);
    throw new OracleError(signal?.aborted ? "Cancelled." : `Could not reach Substratum: ${(e as Error).message}`);
  }
  if (!res.ok || !res.body) {
    let message = `Substratum answered ${res.status}`;
    try {
      const json = (await res.json()) as { error?: { message?: string } };
      if (json.error?.message) message = json.error.message;
    } catch {
      // not JSON
    }
    if (res.status === 404) message = "This Substratum server has no Oracle yet (update the gateway).";
    if (res.status === 401) message = "Sign in to Substratum to ask the Oracle (WabiSabi: Run Onboarding).";
    throw new OracleError(message, res.status);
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
      throw new OracleError(payload?.error?.message || "The Oracle failed.", undefined, payload?.models ? payload : undefined);
    }
  }
  throw new OracleError("The connection closed before the Oracle answered.");
}

function cost(cents: number | null): string {
  return cents === null ? "—" : `$${(cents / 100).toFixed(4)}`;
}

/** Token and cost table in Markdown. */
export function usageTable(answer: Pick<OracleAnswer, "models" | "usage">): string {
  const rows = answer.models.map(
    (m) =>
      `| ${m.model}${m.role === "aggregator" ? " (synthesis)" : ""} | ${m.usage.prompt_tokens} | ${m.usage.completion_tokens} | ${cost(m.cost_cents)} | ${m.ok ? (m.truncated ? "ok (cut off)" : "ok") : `failed: ${m.error ?? ""}`} |`,
  );
  return [
    "| Model | In | Out | Cost | |",
    "|---|--:|--:|--:|---|",
    ...rows,
    `| **Total** | **${answer.usage.prompt_tokens}** | **${answer.usage.completion_tokens}** | **${cost(answer.usage.cost_cents)}** | |`,
  ].join("\n");
}

/** The whole result as a Markdown document. */
export function oracleMarkdown(question: string, answer: OracleAnswer): string {
  const out = [`# Oracle`, "", `> ${question.split("\n").join("\n> ")}`, ""];
  if (answer.content) out.push(answer.content.trim(), "");
  else if (answer.error) out.push(`**No answer:** ${answer.error.message}`, "");
  out.push("## Tokens", "", usageTable(answer), "");
  const refs = answer.models.filter((m) => m.role === "reference" && m.content);
  if (refs.length) {
    out.push("## Each model's answer", "");
    for (const m of refs) out.push(`### ${m.model}`, "", m.content!.trim(), "");
  }
  return out.join("\n");
}
