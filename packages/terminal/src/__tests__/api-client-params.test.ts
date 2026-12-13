/**
 * What the CLI sends to the provider and how it reads the account.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { ApiClient, parseAccountProfile, parseBillingInfo } from "../clients/api-client.js";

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

  const send = async (maxTokens?: number, temperature?: number) => {
    bodies.length = 0;
    const client = new ApiClient({ model: "m", ollama: `http://localhost:${server.port}`, provider: "ollama", maxTokens, temperature });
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

  it("sends the configured temperature, 0 included", async () => {
    expect((await send(undefined, 0.2)).temperature).toBe(0.2);
    expect((await send(undefined, 0)).temperature).toBe(0);
  });

  it("sends no temperature when none is set or it is out of 0–2", async () => {
    expect("temperature" in (await send())).toBe(false);
    expect("temperature" in (await send(undefined, 3))).toBe(false);
    expect("temperature" in (await send(undefined, Number.NaN))).toBe(false);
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

describe("getAccountProfile", () => {
  const withServer = async (
    handler: (req: Request) => Response | Promise<Response>,
    run: (client: ApiClient, seen: string[]) => Promise<void>,
  ) => {
    const seen: string[] = [];
    const server = Bun.serve({ port: 0, fetch: (req) => { seen.push(new URL(req.url).pathname); return handler(req); } });
    const client = new ApiClient({ model: "m", substratum: `http://localhost:${server.port}` });
    try {
      await run(client, seen);
    } finally {
      client.destroy();
      server.stop(true);
    }
  };

  it("lee el usuario de GET /me de Substratum", async () => {
    await withServer(
      () => Response.json({ user: { id: "u1", email: "a@b.c", role: "user", status: "active", twoFactorEnabled: false } }),
      async (client, seen) => {
        expect(await client.getAccountProfile()).toEqual({
          id: "u1", email: "a@b.c", role: "user", status: "active", twoFactorEnabled: false,
        });
        expect(seen).toEqual(["/me"]);
      },
    );
  });

  it("sin sesión (401) dice unauthorized, no un perfil vacío", async () => {
    await withServer(() => Response.json({ error: "Unauthorized" }, { status: 401 }), async (client) => {
      expect(await client.getAccountProfile()).toBe("unauthorized");
    });
  });

  it("un fallo del servidor o un plazo vencido dicen unavailable", async () => {
    await withServer(() => new Response("boom", { status: 500 }), async (client) => {
      expect(await client.getAccountProfile()).toBe("unavailable");
    });
    await withServer(() => new Promise<Response>(() => {}), async (client) => {
      expect(await client.getAccountProfile(200)).toBe("unavailable");
    });
  });

  it("un campo ausente sale null, no inventado", () => {
    expect(parseAccountProfile({ user: { email: "a@b.c" } })).toEqual({
      id: null, email: "a@b.c", role: null, status: null, twoFactorEnabled: null,
    });
    expect(parseAccountProfile(null).email).toBeNull();
  });
});

describe("contribute (D77)", () => {
  const withServer = async (
    handler: (req: Request) => Response | Promise<Response>,
    run: (client: ApiClient, seen: Array<{ path: string; key: string | null; body: unknown }>) => Promise<void>,
  ) => {
    const seen: Array<{ path: string; key: string | null; body: unknown }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push({
          path: new URL(req.url).pathname,
          key: req.headers.get("Idempotency-Key"),
          body: req.method === "POST" ? await req.json() : null,
        });
        return handler(req);
      },
    });
    const client = new ApiClient({ model: "m", substratum: `http://localhost:${server.port}` });
    try {
      await run(client, seen);
    } finally {
      client.destroy();
      server.stop(true);
    }
  };

  it("manda la clave de idempotencia y el cuerpo, y lee la donación", async () => {
    await withServer(
      () => Response.json({ donation: { id: "don-1", amountCents: 500 }, replayed: false }, { status: 201 }),
      async (client, seen) => {
        expect(await client.contribute({ amountCents: 500, communityId: "c1" }, "k-1")).toEqual({
          kind: "done", donationId: "don-1", amountCents: 500, replayed: false,
        });
        expect(seen).toEqual([{ path: "/v1/billing/contribute", key: "k-1", body: { amountCents: 500, communityId: "c1" } }]);
      },
    );
  });

  it("un rechazo con motivo es rejected, con el motivo de Substratum", async () => {
    await withServer(
      () => Response.json({ error: "Your credit balance does not cover this donation" }, { status: 402 }),
      async (client) => {
        expect(await client.contribute({ amountCents: 500 }, "k-1")).toEqual({
          kind: "rejected", status: 402, message: "Your credit balance does not cover this donation",
        });
      },
    );
  });

  it("sin respuesta a tiempo es unknown, nunca failed", async () => {
    await withServer(() => new Promise<Response>(() => {}), async (client) => {
      expect(await client.contribute({ amountCents: 500 }, "k-1", 200)).toEqual({ kind: "unknown" });
    });
  });

  it("un 5xx sin motivo (un proxy) o un 2xx ilegible son unknown", async () => {
    await withServer(() => new Response("<html>bad gateway</html>", { status: 502 }), async (client) => {
      expect(await client.contribute({ amountCents: 500 }, "k-1")).toEqual({ kind: "unknown" });
    });
    await withServer(() => new Response("ok", { status: 201 }), async (client) => {
      expect(await client.contribute({ amountCents: 500 }, "k-1")).toEqual({ kind: "unknown" });
    });
  });

  it("lee los destinos y su comunidad por defecto; sin sesión es unauthorized", async () => {
    await withServer(
      () => Response.json({ communities: [{ id: "c1", name: "Uno" }, { bad: 1 }], defaultCommunityId: "c1" }),
      async (client) => {
        expect(await client.getContributeTargets()).toEqual({ communities: [{ id: "c1", name: "Uno" }], defaultCommunityId: "c1" });
      },
    );
    await withServer(() => Response.json({ error: "no" }, { status: 403 }), async (client) => {
      expect(await client.getContributeTargets()).toBe("unauthorized");
    });
  });
});

describe("subagent role (ARK-483)", () => {
  const withServer = async (run: (url: string, seen: Array<string | null>) => Promise<void>) => {
    const seen: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        if (req.method === "GET") return Response.json({ data: [{ id: "auto" }], models: [{ name: "m" }] });
        seen.push(req.headers.get("x-substratum-task"));
        return Response.json(
          { id: "x", object: "chat.completion", created: 0, model: "auto", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
          { headers: { "x-routed-model": "qwen-small" } },
        );
      },
    });
    try {
      await run(`http://localhost:${server.port}`, seen);
    } finally {
      server.stop(true);
    }
  };

  it("sends the role to Substratum and reads the model it chose", async () => {
    await withServer(async (url, seen) => {
      const client = new ApiClient({ model: "auto", substratum: url, provider: "substratum", subagentRole: "search" });
      try {
        expect(await client.usesSubstratum()).toBe(true);
        const res = await client.chatWithTools([{ role: "user", content: "hi" }], []);
        expect(res.model).toBe("qwen-small");
        expect(seen).toEqual(["search"]);
      } finally {
        client.destroy();
      }
    });
  });

  it("does not send the role to Ollama", async () => {
    await withServer(async (url, seen) => {
      const client = new ApiClient({ model: "m", ollama: url, provider: "ollama", subagentRole: "search" });
      try {
        expect(await client.usesSubstratum()).toBe(false);
        await client.chatWithTools([{ role: "user", content: "hi" }], []);
        expect(seen).toEqual([null]);
      } finally {
        client.destroy();
      }
    });
  });

  it("a chat client without a role sends no role header", async () => {
    await withServer(async (url, seen) => {
      const client = new ApiClient({ model: "auto", substratum: url, provider: "substratum" });
      try {
        await client.chatWithTools([{ role: "user", content: "hi" }], []);
        expect(seen).toEqual([null]);
      } finally {
        client.destroy();
      }
    });
  });
});
