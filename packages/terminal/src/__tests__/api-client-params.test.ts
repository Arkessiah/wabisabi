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
