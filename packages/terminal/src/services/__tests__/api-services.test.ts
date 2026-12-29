/** Each key goes to its own service and nowhere else. Real servers, a fake keychain. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { platform, tmpdir } from "os";
import { join } from "path";
import { authManager } from "../../auth/index.js";
import { ApiClient } from "../../clients/api-client.js";
import { configManager } from "../../config/index.js";
import { addService, checkService, keyStore, listServices, removeService, type ApiService } from "../api-services.js";
import { clearPick, pickModel, pickSources, withChoice } from "../model-route.js";
import { PrivacyLevel, privacyManager } from "../privacy-manager.js";

type Hit = { server: string; path: string; auth: string | null; body: Record<string, unknown> | null };
type Reply = (hit: Hit) => Response | undefined;

let dir: string;
let hits: Hit[];
let reply: Record<string, Reply>;
let servers: Record<string, ReturnType<typeof Bun.serve>>;
let keys: Map<string, string>;
let spies: Array<{ mockRestore(): void }>;
let keySpies: Array<{ mockRestore(): void }>;

const KEY = { uno: "sk-clave-de-uno", dos: "sk-clave-de-dos" };
const url = (server: string) => `http://localhost:${servers[server].port}/v1`;
const chats = () => hits.filter((h) => h.path === "/v1/chat/completions");
const id = (s: ApiService) => `${s.name} ${s.url}`;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "wabi-services-"));
  hits = [];
  reply = {};
  keys = new Map();
  servers = {};
  for (const name of ["uno", "dos", "nube", "ollama"]) {
    servers[name] = Bun.serve({
      port: 0,
      hostname: "localhost",
      async fetch(request) {
        const hit = {
          server: name,
          path: new URL(request.url).pathname,
          auth: request.headers.get("authorization"),
          body: request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : null,
        };
        hits.push(hit);
        const custom = reply[name]?.(hit);
        if (custom) return custom;
        if (hit.body?.stream) {
          return new Response('data: {"choices":[{"delta":{"content":"hecho"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({
          data: [{ id: "m" }, { id: "casa/m" }],
          models: [{ name: "m" }],
          model: hit.body?.model,
          choices: [{ index: 0, message: { role: "assistant", content: "hecho" }, finish_reason: "stop" }],
        });
      },
    });
  }
  const merged = configManager.getMerged();
  spies = [
    spyOn(authManager, "getAuthHeaders").mockResolvedValue({ Authorization: "Bearer SESION" }),
    spyOn(configManager, "getGlobalConfigPath").mockReturnValue(join(dir, "config.jsonc")),
    spyOn(configManager, "getMerged").mockReturnValue({
      ...merged,
      locale: "es",
      privacy: "hybrid",
      apiKey: "CLAVE-DEL-ENTORNO",
      temperature: 0.2,
      maxTokens: 100,
      providers: {
        substratum: { enabled: true, url: `http://localhost:${servers.nube.port}` },
        ollama: { mode: "local", nodes: [{ name: "n", url: `http://localhost:${servers.ollama.port}`, priority: 1 }] },
      },
    }),
  ];
  keySpies = [
    spyOn(keyStore, "get").mockImplementation((s) => keys.get(id(s)) ?? null),
    spyOn(keyStore, "set").mockImplementation((s, key) => Boolean(keys.set(id(s), key))),
    spyOn(keyStore, "delete").mockImplementation((s) => (keys.delete(id(s)), true)),
  ];
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
  await addService("uno", url("uno"), KEY.uno);
  await addService("dos", `${url("dos")}/`, KEY.dos);
  hits = [];
});
afterEach(() => {
  for (const spy of [...spies, ...keySpies]) spy.mockRestore();
  for (const server of Object.values(servers)) server.stop(true);
  clearPick();
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
  rmSync(dir, { recursive: true, force: true });
});

const client = (model: string) => new ApiClient({ ...configManager.getMerged(), model });
async function ask(model: string): Promise<string> {
  const c = client(model);
  const res = await c.chatWithTools([{ role: "user", content: "CODIGO" }], []);
  c.destroy();
  return res.choices[0]?.message.content ?? "";
}
async function stream(model: string): Promise<string> {
  const c = client(model);
  const chunks = c.chatWithToolsStream([{ role: "user", content: "CODIGO" }], []);
  for (;;) {
    const { done, value } = await chunks.next();
    if (done) return (c.destroy(), (value as { content: string }).content);
  }
}

describe("a donde va cada clave", () => {
  test("cada servicio recibe la suya y el nombre del modelo sin el del servicio", async () => {
    pickSources(["ollama", "substratum", "api"]);
    for (const send of [ask, stream]) {
      hits = [];
      for (const model of ["uno/m", "dos/casa/m"]) {
        pickModel(model, "api");
        expect(await send(model)).toBe("hecho");
      }
      expect(chats().map((h) => [h.server, h.auth, h.body?.model])).toEqual([
        ["uno", `Bearer ${KEY.uno}`, "m"],
        ["dos", `Bearer ${KEY.dos}`, "casa/m"],
      ]);
    }
  });

  test("el modelo que responde se nombra igual que el elegido", async () => {
    pickSources(["api"]);
    pickModel("dos/casa/m", "api");
    const c = client("dos/casa/m");
    expect((await c.chatWithTools([{ role: "user", content: "x" }], [])).model).toBe("dos/casa/m");
    c.destroy();
  });

  test("ni Ollama ni Substratum reciben una clave de servicio, ni al reves", async () => {
    pickSources(["api", "ollama", "substratum"]);
    for (const [model, source] of [["m", "ollama"], ["m", "substratum"], ["uno/m", "api"]] as const) {
      pickModel(model, source);
      await ask(model);
    }
    expect(chats().map((h) => [h.server, h.auth])).toEqual([
      ["ollama", "Bearer CLAVE-DEL-ENTORNO"],
      ["nube", "Bearer SESION"],
      ["uno", `Bearer ${KEY.uno}`],
    ]);
  });

  test("si la direccion cambia en el fichero, no se envia nada a la nueva", async () => {
    writeFileSync(join(dir, "api-services.json"), JSON.stringify([{ name: "uno", url: url("dos") }]));
    pickSources(["api"]);
    pickModel("uno/m", "api");
    expect(await ask("uno/m")).toContain("No se puede leer la clave de uno");
    expect(hits).toEqual([]);
  });

  test("no sigue una redireccion", async () => {
    reply.uno = () => Response.redirect(`${url("dos")}/chat/completions`, 307);
    pickSources(["api"]);
    pickModel("uno/m", "api");
    expect(await ask("uno/m")).toContain("manda a otra dirección");
    expect(hits.filter((h) => h.server === "dos")).toEqual([]);
  });

  test("un error que repite la clave no la ensena", async () => {
    reply.uno = (h) => new Response(`bad key ${h.auth}`, { status: 401 });
    pickSources(["api"]);
    pickModel("uno/m", "api");
    const answer = await ask("uno/m");
    expect(answer).toContain("bad key Bearer ***");
    expect(answer).not.toContain(KEY.uno);
    await expect(stream("uno/m")).rejects.toThrow("***");
  });
});

describe("cuando no se puede", () => {
  test("en local no se usa ningun servicio, tampoco por un objetivo", async () => {
    await withChoice(() => ({ privacy: "local", route: { sources: ["api"], model: "uno/m", source: "api" } }), () => ask("uno/m"));
    pickSources(["api"]);
    pickModel("uno/m", "api");
    privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
    await ask("uno/m");
    expect(await client("m").listSource("api")).toMatchObject({ ok: false });
    expect(hits.filter((h) => h.server !== "ollama")).toEqual([]);
  });

  test("si el servicio falla es un error y no se prueba con otra fuente", async () => {
    servers.uno.stop(true);
    pickSources(["api", "substratum", "ollama"]);
    pickModel("uno/m", "api");
    expect(await ask("uno/m")).toStartWith("Error:");
    expect(chats()).toEqual([]);
  }, 30_000);

  test("sin marcar las API keys, el modelo de un servicio no va a otra fuente", async () => {
    expect(await ask("uno/m")).toContain("las API keys no están marcadas");
    for (const sources of [["substratum", "ollama"], ["substratum"]] as const) {
      pickSources([...sources]);
      expect(await ask("uno/m")).toContain("las API keys no están marcadas");
    }
    await expect(stream("uno/m")).rejects.toThrow("no están marcadas");
    expect(chats()).toEqual([]);
  });

  test("un servicio caido no esconde a los demas, y se dice", async () => {
    reply.uno = () => new Response("", { status: 500 });
    const list = await client("m").listSource("api");
    expect(list).toMatchObject({ ok: true, models: ["dos/m", "dos/casa/m"] });
    expect(list.ok && list.failed?.[0]).toContain("uno");
    expect(await client("m").findModel("dos/m", ["api"])).toBe("api");
    await expect(client("m").findModel("uno/m", ["api"])).rejects.toThrow("uno");
  });

  test("un servicio quitado con su modelo elegido da un error claro", async () => {
    pickSources(["api"]);
    pickModel("uno/m", "api");
    removeService("UNO");
    expect(keys.size).toBe(1);
    expect(await ask("uno/m")).toContain("no es de ninguno de tus servicios");
    expect(chats()).toEqual([]);
  });
});

test("si el modelo no admite max_tokens o temperature, se repite sin ellos y se recuerda", async () => {
  reply.uno = ({ body }) => {
    if (!body) return undefined;
    if ("max_tokens" in body) return new Response("Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens'.", { status: 400 });
    if ("temperature" in body) return new Response("'temperature' does not support 0.2", { status: 400 });
    return undefined;
  };
  pickSources(["api"]);
  pickModel("uno/m", "api");
  const c = client("uno/m");
  for (let i = 0; i < 2; i++) {
    const res = await c.chatWithTools([{ role: "user", content: "x" }], []);
    expect(res.choices[0]?.message.content).toBe("hecho");
  }
  expect(chats().length).toBe(4);
  expect(chats()[3].body).toMatchObject({ max_completion_tokens: 100 });
  c.destroy();
});

describe("anadir", () => {
  test("la clave no se escribe en ningun fichero", () => {
    expect(listServices()).toEqual([{ name: "uno", url: url("uno") }, { name: "dos", url: url("dos") }]);
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf-8")).not.toContain("sk-");
    if (platform() !== "win32") expect(statSync(join(dir, "api-services.json")).mode & 0o777).toBe(0o600);
  });

  test("sin llavero no se guarda nada", async () => {
    keySpies.push(spyOn(keyStore, "set").mockReturnValue(false));
    await expect(addService("tres", url("dos"), "sk-otra-clave")).rejects.toThrow("llavero");
    expect(listServices().map((s) => s.name)).toEqual(["uno", "dos"]);
  });

  test("una clave que el servicio no acepta no se guarda", async () => {
    reply.dos = () => new Response("", { status: 401 });
    await expect(addService("tres", url("dos"), "sk-otra-clave")).rejects.toThrow("no acepta la clave");
    expect(keys.size).toBe(2);
  });

  const bad: Array<[string, string, string, string]> = [
    ["nombre reservado", "ollama", "https://a.test/v1", "sk-otra-clave"],
    ["nombre con barra", "a/b", "https://a.test/v1", "sk-otra-clave"],
    ["http fuera de casa", "tres", "http://a.test/v1", "sk-otra-clave"],
    ["parece de casa y no lo es", "tres", "http://localhost.a.test/v1", "sk-otra-clave"],
    ["usuario en la direccion", "tres", "https://u:p@a.test/v1", "sk-otra-clave"],
    ["comillas en la direccion", "tres", "https://a.test/v1'x", "sk-otra-clave"],
    ["comillas en la clave", "tres", "https://a.test/v1", 'sk-otra" -A "'],
    ["clave de dos lineas", "tres", "https://a.test/v1", "sk-otra-clave\ndelete-keychain"],
    ["clave vacia", "tres", "https://a.test/v1", ""],
  ];
  for (const [name, service, address, key] of bad) {
    test(`se rechaza sin llamar a nadie: ${name}`, async () => {
      const fetched = spyOn(globalThis, "fetch");
      spies.push(fetched);
      await expect(addService(service, address, key)).rejects.toThrow();
      expect(fetched).not.toHaveBeenCalled();
    });
  }

  const hosts: Array<[string, boolean]> = [
    ["mac.equipo.ts.net", true], ["100.64.0.1", true], ["100.127.255.254", true],
    ["100.63.0.1", false], ["100.128.0.1", false], ["ts.net.a.test", false], ["falsots.net", false],
  ];
  for (const [host, allowed] of hosts) {
    test(`http en ${host}: ${allowed ? "se admite" : "se rechaza"}`, () => {
      const check = () => checkService("tres", `http://${host}/v1`);
      if (allowed) expect(check).not.toThrow();
      else expect(check).toThrow("https");
    });
  }

  test("un fichero que no se entiende es un error, no una lista vacia", async () => {
    writeFileSync(join(dir, "api-services.json"), "{roto");
    expect(() => listServices()).toThrow("No se entiende");
    expect(await client("m").listSource("api")).toMatchObject({ ok: false });
    await expect(addService("tres", url("dos"), "sk-otra-clave")).rejects.toThrow("No se entiende");
    expect(readFileSync(join(dir, "api-services.json"), "utf-8")).toBe("{roto");
  });
});

// On macOS and Linux it would touch the user's own keychain.
test.if(platform() === "win32")("Windows: la clave se guarda cifrada, se lee y se borra", () => {
  for (const spy of keySpies) spy.mockRestore();
  const before = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = dir;
  try {
    const service = { name: "uno", url: "https://a.test/v1" };
    expect(keyStore.get(service)).toBeNull();
    expect(keyStore.set(service, KEY.uno)).toBe(true);
    expect(keyStore.get(service)).toBe(KEY.uno);
    expect(keyStore.get({ ...service, url: "https://b.test/v1" })).toBeNull();
    const [saved] = readdirSync(join(dir, "wabisabi-keys"));
    expect(readFileSync(join(dir, "wabisabi-keys", saved), "utf-8")).not.toContain(KEY.uno);
    expect(keyStore.delete(service)).toBe(true);
    expect(existsSync(join(dir, "wabisabi-keys", saved))).toBe(false);
  } finally {
    process.env.LOCALAPPDATA = before;
  }
}, 60_000);
