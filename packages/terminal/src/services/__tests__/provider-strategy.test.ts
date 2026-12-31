/** Where a request goes when nothing was picked: every request is counted, not only the answer. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { authManager } from "../../auth/index.js";
import { ApiClient } from "../../clients/api-client.js";
import { configManager } from "../../config/index.js";
import { GlobalConfigSchema } from "../../config/schema.js";
import { clearPick, pickModel, pickSources, restoreRoute } from "../model-route.js";
import { PrivacyLevel, privacyManager } from "../privacy-manager.js";
import { describeStrategy, STRATEGIES, strategyPrivacyNote, type StrategyId } from "../provider-strategy.js";

const CLOUD = "http://substratum.test";
const OLLAMA = "http://ollama.test";
const realFetch = globalThis.fetch;

let strategy: StrategyId | undefined;
let substratumEnabled: boolean;
let down: string[];
let urls: string[];
let clients: ApiClient[];
let spies: { mockRestore(): void }[];

const config = () => GlobalConfigSchema.parse({
  locale: "en",
  providerStrategy: strategy,
  providers: {
    substratum: { enabled: substratumEnabled, url: CLOUD },
    ollama: { nodes: [{ name: "n", url: OLLAMA }] },
  },
});

beforeEach(() => {
  strategy = undefined;
  substratumEnabled = true;
  down = [];
  urls = [];
  clients = [];
  spies = [
    spyOn(authManager, "getAuthHeaders").mockResolvedValue({}),
    spyOn(configManager, "readPrivacy").mockReturnValue(undefined),
    spyOn(configManager, "getMerged").mockImplementation(config),
  ];
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    if (down.some((base) => url.startsWith(base))) throw new Error("Unable to connect."); // What Bun throws.
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "both" }, { name: "small" }] });
    if (url.endsWith("/v1/models")) return Response.json({ data: [{ id: "both" }, { id: "big" }] });
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const client of clients) client.destroy();
  for (const spy of spies) spy.mockRestore();
  clearPick();
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
});

function open(model: string, options: object = {}): ApiClient {
  const client = new ApiClient({ ...config(), model, ...options });
  clients.push(client);
  return client;
}
const send = async (client: ApiClient) =>
  (await client.chatWithTools([{ role: "user", content: "CODE" }], [])).choices[0]?.message.content ?? "";
const ask = (model: string, options?: object) => send(open(model, options));
const chats = () => urls.filter((u) => u.endsWith("/chat/completions")).map((u) => new URL(u).origin);
const toCloud = () => urls.filter((u) => u.startsWith(CLOUD));

describe("order", () => {
  test("every strategy of the config is listed, once", () => {
    const ids = GlobalConfigSchema.shape.providerStrategy.unwrap().options;
    expect(STRATEGIES.map((s) => s.id).sort()).toEqual([...ids].sort());
  });

  for (const { id, sources } of STRATEGIES) {
    test(`${id}: a model that both have goes to ${sources[0]}`, async () => {
      strategy = id;
      expect(await ask("both")).toBe("ok");
      expect(chats()).toEqual([sources[0] === "ollama" ? OLLAMA : CLOUD]);
      if (!sources.includes("substratum")) expect(toCloud()).toEqual([]);
    });
  }

  test("a config from before, without a strategy, looks in Ollama first", async () => {
    await ask("both");
    await ask("big");
    expect(chats()).toEqual([OLLAMA, CLOUD]);
  });

  test("a change applies from the next message of an open session", async () => {
    const client = open("both");
    await send(client);
    strategy = "cloud";
    await send(client);
    strategy = "local";
    await send(client);
    expect(chats()).toEqual([OLLAMA, CLOUD, OLLAMA]);
  });

  test("auto goes to Substratum, unless the strategy leaves it out", async () => {
    down = [OLLAMA];
    expect(await ask("auto")).toBe("ok");
    expect(chats()).toEqual([CLOUD]);
    strategy = "local";
    expect(await ask("auto")).toContain('"Ollama Local" strategy does not use it');
    expect(chats()).toEqual([CLOUD]);
  });
});

describe("what the palette says", () => {
  for (const locale of ["en", "es"] as const) {
    test(`every description fits in its row, also the active one (${locale})`, () => {
      spies.push(spyOn(configManager, "getMerged").mockImplementation(() => ({ ...config(), locale })));
      for (const s of STRATEGIES) {
        // 58 columns inside the frame: 4 of markers, the label, " ✓" and a space.
        expect(4 + s.label.length + 2 + 1 + describeStrategy(s).length).toBeLessThanOrEqual(58);
      }
    });
  }

  test('"Ollama Local" is told apart from the "local" privacy', () => {
    expect(describeStrategy(STRATEGIES.find((s) => s.id === "local")!)).toContain('not "local" privacy');
  });

  test("only the strategies without Substratum explain what still goes out", () => {
    expect(STRATEGIES.filter(strategyPrivacyNote).map((s) => s.id)).toEqual(["local", "cluster"]);
  });
});

describe("it never turns Substratum on", () => {
  beforeEach(() => (substratumEnabled = false));

  test("with it off, mixed strategies only use Ollama, also when Ollama is down", async () => {
    for (const id of ["hybrid-local-first", "hybrid-cloud-first", "hybrid-full", "cluster-cloud"] as const) {
      strategy = id;
      expect(await ask("both")).toBe("ok");
    }
    down = [OLLAMA];
    expect(await ask("both")).toContain("Ollama is not responding");
    expect(toCloud()).toEqual([]);
  });

  test("cloud with it off is an error that says how to turn it on, and nothing is sent", async () => {
    strategy = "cloud";
    expect(await ask("both")).toMatch(/Substratum, and it is off.*config --wizard.*Ctrl\+P/);
    expect(urls).toEqual([]);
  });
});

describe("a source that fails is an error, not a jump to the other", () => {
  test("Ollama down: the default strategy says so and names itself", async () => {
    down = [OLLAMA];
    for (const model of ["both", "big"]) {
      expect(await ask(model)).toMatch(/Ollama is not responding.*"Local \+ Cloud" strategy.*Ctrl\+P/);
    }
    expect(toCloud()).toEqual([]);
  });

  test("Ollama going down in the middle of a session", async () => {
    const client = open("both");
    await send(client);
    down = [OLLAMA];
    urls = [];
    for (let i = 0; i < 5; i++) expect(await send(client)).toContain("Ollama is not responding");
    expect(toCloud()).toEqual([]);
  });

  test("the same when the answer is streamed", async () => {
    const client = open("both");
    await send(client);
    down = [OLLAMA];
    urls = [];
    const stream = client.chatWithToolsStream([{ role: "user", content: "CODE" }], []);
    await expect(stream.next()).rejects.toThrow(/Ollama is not responding.*"Local \+ Cloud" strategy/);
    expect(toCloud()).toEqual([]);
  });

  test("Substratum down with cloud first: Ollama is not asked", async () => {
    strategy = "hybrid-cloud-first";
    down = [CLOUD];
    expect(await ask("both")).toMatch(/Substratum is not responding.*"Cloud \+ Local" strategy/);
    expect(urls.filter((u) => u.startsWith(OLLAMA))).toEqual([]);
  });

  test("the banner does not say Ollama is ready when it is the only source and it is down", async () => {
    substratumEnabled = false;
    down = [OLLAMA];
    const client = open("both");
    await client.detectProvider();
    expect(client.isProviderAvailable()).toBe(false);
    expect(client.unavailableReason).toContain("Ollama is not responding");
  });

  test("the banner says why there is nothing to use", async () => {
    down = [OLLAMA];
    const client = open("both");
    await client.detectProvider();
    expect(client.isProviderAvailable()).toBe(false);
    expect(client.unavailableReason).toContain("Ollama is not responding");
    down = [];
    expect(await client.detectProvider()).toBe("ollama");
    expect(client.isProviderAvailable()).toBe(true);
    expect(client.unavailableReason).toBeUndefined();
  });
});

describe("what wins over the strategy", () => {
  test('"local"', async () => {
    strategy = "cloud";
    privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
    expect(await ask("both")).toBe("ok");
    down = [OLLAMA];
    expect(await ask("both")).toStartWith("Error:");
    expect(toCloud()).toEqual([]);
  });

  test("--provider", async () => {
    await ask("both", { provider: "substratum" });
    strategy = "cloud";
    await ask("both", { provider: "ollama" });
    expect(chats()).toEqual([CLOUD, OLLAMA]);
  });

  test("the sources and the model picked, also when a session is reopened", async () => {
    pickSources(["substratum"]);
    await ask("both");
    strategy = "cloud";
    clearPick();
    pickModel("both", "ollama");
    await ask("both");
    clearPick();
    expect(restoreRoute({ route: { sources: ["ollama", "substratum"] } })).toBe(true);
    await ask("both");
    expect(chats()).toEqual([CLOUD, OLLAMA, OLLAMA]);
  });
});
