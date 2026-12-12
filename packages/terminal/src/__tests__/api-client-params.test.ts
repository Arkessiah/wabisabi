/**
 * What the CLI sends to the provider and how it reads the account.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { ApiClient } from "../clients/api-client.js";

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
