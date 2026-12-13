import { describe, test, expect } from "bun:test";
import { askOracle, oracleMarkdown, OracleError, type OracleAnswer } from "../oracle";

const ANSWER: OracleAnswer = {
  aggregator: "agg",
  content: "Yes, 17 is prime.",
  models: [
    { model: "llama", role: "reference", ok: true, content: "Yes.", latency_ms: 900, usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }, cost_cents: 0 },
    { model: "gpt", role: "reference", ok: false, error: "timed out", latency_ms: 120000, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, cost_cents: null },
    { model: "agg", role: "aggregator", ok: true, truncated: true, latency_ms: 1500, usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 }, cost_cents: 0.5 },
  ],
  usage: { prompt_tokens: 40, completion_tokens: 16, total_tokens: 56, cost_cents: 0.5 },
};

function sseResponse(...events: [string, unknown][]): Response {
  const text = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function transport(res: Response) {
  const sent: { path: string; body: any }[] = [];
  return {
    sent,
    post: async (path: string, body: unknown) => {
      sent.push({ path, body });
      return res;
    },
  };
}

describe("askOracle (extension)", () => {
  test("posts the question, reports progress and returns the answer", async () => {
    const t = transport(sseResponse(["start", { models: ["llama", "gpt"], aggregator: "agg" }], ["model", ANSWER.models[0]], ["answer", ANSWER]));
    const seen: string[] = [];
    const answer = await askOracle(t, "Is 17 prime?", (e) => seen.push(e.type));
    expect(answer.content).toBe("Yes, 17 is prime.");
    expect(seen).toEqual(["start", "model"]);
    expect(t.sent).toEqual([{ path: "/v1/oracle", body: { question: "Is 17 prime?", stream: true } }]);
  });

  test("turns 402 into a readable error", async () => {
    const t = transport(new Response(JSON.stringify({ error: { message: "Insufficient balance" } }), { status: 402 }));
    const err = await askOracle(t, "q").catch((e) => e);
    expect(err).toBeInstanceOf(OracleError);
    expect(err.status).toBe(402);
    expect(err.message).toBe("Insufficient balance");
  });

  test("asks to sign in on 401", async () => {
    const t = transport(new Response("{}", { status: 401 }));
    const err = await askOracle(t, "q").catch((e) => e);
    expect(err.message).toMatch(/Sign in to Substratum/);
  });

  test("keeps the spend of a run that failed", async () => {
    const failed = { ...ANSWER, content: undefined, error: { message: "aggregator failed", code: "aggregator_failed" } };
    const err = await askOracle(transport(sseResponse(["error", failed])), "q").catch((e) => e);
    expect(err.answer.usage.total_tokens).toBe(56);
  });
});

describe("oracleMarkdown", () => {
  test("synthesis, token table and each model's answer", () => {
    const md = oracleMarkdown("Is 17 prime?", ANSWER);
    expect(md).toContain("> Is 17 prime?");
    expect(md).toContain("Yes, 17 is prime.");
    expect(md).toContain("| agg (synthesis) | 30 | 12 | $0.0050 | ok (cut off) |");
    expect(md).toContain("| llama | 10 | 4 | $0.0000 | ok |");
    expect(md).toContain("| gpt | 0 | 0 | — | failed: timed out |");
    expect(md).toContain("| **Total** | **40** | **16** | **$0.0050** | |");
    expect(md).toContain("### llama\n\nYes.");
    expect(md).not.toContain("### gpt");
  });
});
