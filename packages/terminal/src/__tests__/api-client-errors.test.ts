/**
 * What the user reads when a request fails. The provider probe and the request
 * can disagree: a saturated server misses the short probe and still takes the
 * request, so the message must describe the request.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { ApiClient } from "../clients/api-client.js";
import { GlobalConfigSchema } from "../config/schema.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Every probe fails; only the chat request gets `chat`. `--provider` is what still probes. */
async function failWith(chat: () => Response): Promise<string> {
  // @ts-expect-error -- deliberate test double
  globalThis.fetch = async (url: string | URL) => {
    if (String(url).endsWith("/chat/completions")) return chat();
    throw new TypeError("probe failed");
  };
  const config = GlobalConfigSchema.parse({
    model: "m",
    providers: {
      substratum: { enabled: true, url: "http://localhost:1" },
      ollama: { mode: "local", nodes: [{ name: "local", url: "http://localhost:1", priority: 1 }] },
    },
  });
  const res = await new ApiClient({ ...config, provider: "substratum" }).chatWithTools([{ role: "user", content: "hola" }], []);
  expect(res.choices[0]?.finish_reason).toBe("error");
  return res.choices[0]?.message?.content ?? "";
}

describe("mensaje de error cuando el sondeo del proveedor fallo", () => {
  test("un tiempo agotado se cuenta como tiempo agotado", async () => {
    const msg = await failWith(() => {
      throw new DOMException("aborted", "AbortError");
    });
    expect(msg).toContain("timed out after 120s");
    expect(msg).not.toContain("No AI providers available");
  });

  test("una respuesta HTTP de error se muestra tal cual", async () => {
    const msg = await failWith(() => new Response("model not found", { status: 404 }));
    expect(msg).toContain("HTTP 404: model not found");
  });

  test("si de verdad no hay nadie escuchando, pide configurar un proveedor", async () => {
    const msg = await failWith(() => {
      throw new Error("Unable to connect");
    });
    expect(msg).toContain("No AI providers available");
  });
});
