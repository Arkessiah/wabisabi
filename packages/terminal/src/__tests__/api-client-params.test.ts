/**
 * What the CLI sends to the provider and how it reads the account.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { ApiClient, parseBillingInfo } from "../clients/api-client.js";

describe("output cap", () => {
  let server: ReturnType<typeof Bun.serve>;
  const bodies: Record<string, unknown>[] = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "GET") return Response.json({ data: [{ id: "m" }], models: [{ name: "m" }] });
        bodies.push((await req.json()) as Record<string, unknown>);
        const chunk = { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
  });
  afterAll(() => server.stop(true));

  const send = async (maxTokens?: number) => {
    bodies.length = 0;
    const client = new ApiClient({ model: "m", ollama: `http://localhost:${server.port}`, provider: "ollama", maxTokens });
    try {
      const stream = client.chatWithToolsStream([{ role: "user", content: "hi" }], []);
      while (!(await stream.next()).done) { /* drain */ }
    } finally {
      client.destroy();
    }
    return bodies[0];
  };

  it("sends the configured maxTokens as max_tokens", async () => {
    expect((await send(8192)).max_tokens).toBe(8192);
  });

  it("sends no max_tokens when none is configured", async () => {
    expect("max_tokens" in (await send())).toBe(false);
  });
});

describe('model "auto" (Substratum chooses)', () => {
  let server: ReturnType<typeof Bun.serve>;
  const asked: unknown[] = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "GET") return Response.json({ data: [{ id: "auto" }], models: [{ name: "m" }] });
        asked.push(((await req.json()) as { model: unknown }).model);
        const chunk = { model: "ignored-when-routed", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream", "x-routed-model": "qwen3:32b" },
        });
      },
    });
  });
  afterAll(() => server.stop(true));

  const drain = async (client: ApiClient) => {
    try {
      const stream = client.chatWithToolsStream([{ role: "user", content: "hi" }], []);
      let step = await stream.next();
      while (!step.done) step = await stream.next();
      return step.value;
    } finally {
      client.destroy();
    }
  };

  it("is sent to Substratum as is, and the routed model comes back", async () => {
    asked.length = 0;
    const url = `http://localhost:${server.port}`;
    const result = await drain(new ApiClient({ model: "auto", substratum: url, provider: "substratum" }));
    expect(asked).toEqual(["auto"]);
    expect(result.servedModel).toBe("qwen3:32b");
  });

  it("is refused before reaching Ollama, which does not know it", async () => {
    asked.length = 0;
    const client = new ApiClient({ model: "auto", ollama: `http://localhost:${server.port}`, provider: "ollama" });
    await expect(drain(client)).rejects.toThrow(/Model "auto" lets Substratum choose the model/);
    expect(asked).toEqual([]);
  });
});

describe("parseBillingInfo", () => {
  it("reads Substratum's account fields", () => {
    expect(
      parseBillingInfo({
        planId: "pro", creditBalanceCents: 1250, creditBalanceFormatted: "$12.50",
        includedTokensRemaining: 90000, tokensUsedThisPeriod: 10000, canMakeRequests: true,
      }),
    ).toEqual({
      planId: "pro", balance: "$12.50", includedTokensRemaining: 90000, tokensUsedThisPeriod: 10000, canMakeRequests: true,
    });
  });

  it("never turns a missing field into a zero", () => {
    // The old daily shape: none of these fields exists any more.
    expect(parseBillingInfo({ tokensUsed: 5, dailyLimit: 100 })).toEqual({
      planId: null, balance: null, includedTokensRemaining: null, tokensUsedThisPeriod: null, canMakeRequests: null,
    });
    expect(parseBillingInfo(null).tokensUsedThisPeriod).toBeNull();
  });

  it("keeps a real zero", () => {
    expect(parseBillingInfo({ includedTokensRemaining: 0, canMakeRequests: false })).toMatchObject({
      includedTokensRemaining: 0, canMakeRequests: false,
    });
  });
});

describe("getBillingInfo", () => {
  it("devuelve null al vencer el plazo si Substratum acepta y no contesta (el host inalcanzable solo se ha probado a mano)", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    const client = new ApiClient({ model: "m", substratum: `http://localhost:${server.port}` });
    try {
      const started = Date.now();
      expect(await client.getBillingInfo(200)).toBeNull();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      client.destroy();
      server.stop(true);
    }
  });

  it("lee el saldo cuando Substratum contesta", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ planId: "pro", creditBalanceFormatted: "12,00 €" }),
    });
    const client = new ApiClient({ model: "m", substratum: `http://localhost:${server.port}` });
    try {
      expect(await client.getBillingInfo()).toMatchObject({ planId: "pro", balance: "12,00 €" });
    } finally {
      client.destroy();
      server.stop(true);
    }
  });

  it("un error HTTP es fallo (null), no una cuenta vacía", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 401 }) });
    const client = new ApiClient({ model: "m", substratum: `http://localhost:${server.port}` });
    try {
      expect(await client.getBillingInfo()).toBeNull();
    } finally {
      client.destroy();
      server.stop(true);
    }
  });
});
