import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { authManager } from "../auth/index.js";
import {
  askOracle,
  formatCost,
  formatUsageTable,
  OracleError,
  readSse,
  type OracleAnswer,
} from "../clients/oracle-client.js";
import { parseModels } from "../oracle-command.js";

const ANSWER: OracleAnswer = {
  aggregator: "agg",
  content: "Sí, 17 es primo.",
  models: [
    { model: "llama", role: "reference", ok: true, content: "Sí.", latency_ms: 900, usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }, cost_cents: 0 },
    { model: "gpt", role: "reference", ok: false, error: "timed out", latency_ms: 120000, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, cost_cents: null },
    { model: "agg", role: "aggregator", ok: true, truncated: true, latency_ms: 1500, usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 }, cost_cents: 0.5 },
  ],
  usage: { prompt_tokens: 40, completion_tokens: 16, total_tokens: 56, cost_cents: 0.5 },
};

function sse(...events: [string, unknown][]): ReadableStream<Uint8Array> {
  const text = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("") + "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(text);
  // Deliver it in small pieces, as a network would.
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close();
      c.enqueue(bytes.slice(i, i + 7));
      i += 7;
    },
  });
}

const savedUrl = process.env.SUBSTRATUM_URL;
let fetchSpy: ReturnType<typeof spyOn>;
let sent: { url: string; body: any; headers: any } | null;

beforeEach(() => {
  process.env.SUBSTRATUM_URL = "http://localhost:8080";
  sent = null;
  spyOn(authManager, "getAuthHeaders").mockResolvedValue({ Authorization: "Bearer a.b.c" });
  spyOn(authManager, "getSessionId").mockReturnValue(null as any);
});

afterEach(() => {
  fetchSpy?.mockRestore();
  if (savedUrl === undefined) delete process.env.SUBSTRATUM_URL;
  else process.env.SUBSTRATUM_URL = savedUrl;
});

function mockFetch(res: Response) {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: any) => {
    sent = { url, body: JSON.parse(init.body), headers: init.headers };
    return res;
  }) as any);
}

describe("readSse", () => {
  test("splits events even when chunks cut lines in half", async () => {
    const got: string[] = [];
    for await (const e of readSse(sse(["start", { a: 1 }], ["model", { b: 2 }]))) got.push(`${e.event}:${e.data}`);
    expect(got).toEqual(['start:{"a":1}', 'model:{"b":2}', "message:[DONE]"]);
  });
});

describe("askOracle", () => {
  test("streams progress and resolves to the answer", async () => {
    mockFetch(new Response(sse(
      ["start", { models: ["llama", "gpt"], aggregator: "agg" }],
      ["model", ANSWER.models[0]],
      ["answer", ANSWER],
    ), { status: 200 }));
    const seen: string[] = [];
    const answer = await askOracle("¿17 es primo?", { models: ["llama", "gpt"], maxTokens: 300 }, (e) => seen.push(e.type));

    expect(answer.content).toBe("Sí, 17 es primo.");
    expect(seen).toEqual(["start", "model"]);
    expect(sent!.url).toBe("http://localhost:8080/v1/oracle");
    expect(sent!.body).toEqual({ question: "¿17 es primo?", models: ["llama", "gpt"], max_tokens: 300, stream: true });
    expect(sent!.headers.Authorization).toBe("Bearer a.b.c");
  });

  test("turns a refusal into an OracleError with the server's message", async () => {
    mockFetch(new Response(JSON.stringify({ error: { message: "Insufficient balance", code: "billing_insufficient" } }), { status: 402 }));
    const err = await askOracle("q").catch((e) => e);
    expect(err).toBeInstanceOf(OracleError);
    expect(err.status).toBe(402);
    expect(err.code).toBe("billing_insufficient");
    expect(err.message).toBe("Insufficient balance");
  });

  test("explains a server without the Oracle", async () => {
    mockFetch(new Response("not found", { status: 404 }));
    const err = await askOracle("q").catch((e) => e);
    expect(err.message).toMatch(/no Oracle yet/);
  });

  test("gives up on a server that never answers, without hanging", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => new Promise(() => {})) as any);
    const err = await askOracle("q", { connectTimeoutMs: 30 }).catch((e) => e);
    expect(err).toBeInstanceOf(OracleError);
    expect(err.message).toMatch(/Could not reach Substratum at http:\/\/localhost:8080/);
  });

  test("the connect limit does not cut a run that is already streaming", async () => {
    let push!: (s: string) => void;
    let end!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (s) => c.enqueue(new TextEncoder().encode(s));
        end = () => c.close();
      },
    });
    mockFetch(new Response(body, { status: 200 }));
    const pending = askOracle("q", { connectTimeoutMs: 20 });
    await new Promise((r) => setTimeout(r, 60)); // well past the connect limit
    push(`event: answer\ndata: ${JSON.stringify(ANSWER)}\n\n`);
    end();
    expect((await pending).content).toBe("Sí, 17 es primo.");
  });

  test("keeps what a failed run spent", async () => {
    const failed = { ...ANSWER, content: undefined, error: { message: "None of the models answered", code: "no_reference_answers" } };
    mockFetch(new Response(sse(["error", failed]), { status: 200 }));
    const err = await askOracle("q").catch((e) => e);
    expect(err.code).toBe("no_reference_answers");
    expect(err.answer.usage.total_tokens).toBe(56);
  });
});

describe("formatting", () => {
  test("cost: null is unknown, not free", () => {
    expect(formatCost(null)).toBe("—");
    expect(formatCost(0)).toBe("$0.0000");
    expect(formatCost(12.5)).toBe("$0.1250");
  });

  test("the table has a row per model and the total", () => {
    const plain = formatUsageTable(ANSWER).replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain("agg (synthesis)");
    expect(plain).toMatch(/agg \(synthesis\).*ok \(cut off\)/);
    expect(plain).toMatch(/llama\s+10\s+4\s+\$0\.0000\s+ok$/m);
    expect(plain).toMatch(/gpt\s+0\s+0\s+—\s+failed/);
    expect(plain).toMatch(/Total\s+40\s+16\s+\$0\.0050/);
  });

  test("parseModels", () => {
    expect(parseModels(" a, b ,,c")).toEqual(["a", "b", "c"]);
    expect(parseModels("")).toBeUndefined();
    expect(parseModels(undefined)).toBeUndefined();
  });
});
