/**
 * "local" is an authority, not a label: nothing may reach a model outside Ollama.
 * Every test records each URL requested, so a silent probe fails it too.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { authManager } from "../auth/index.js";
import { ApiClient } from "../clients/api-client.js";
import { askOracle } from "../clients/oracle-client.js";
import { ConfigManager, configManager } from "../config/index.js";
import { GlobalConfigSchema } from "../config/schema.js";
import { CortexClient } from "../cortex/client.js";
import { CortexConfigSchema } from "../cortex/schema.js";
import { isLocalOnly } from "../services/privacy-gate.js";
import { PrivacyLevel, privacyManager } from "../services/privacy-manager.js";

const CLOUD = "http://substratum.test";
const OLLAMA = "http://ollama.test";
const realFetch = globalThis.fetch;

let dir: string;
let urls: string[];
let ollamaUp: boolean;
let savedPrivacy: ReturnType<typeof configManager.getGlobal>["privacy"];
let spies: { mockRestore(): void }[];

function writeConfig(root: string, content: object | string): void {
  mkdirSync(join(root, ".wabisabi"), { recursive: true });
  writeFileSync(
    join(root, ".wabisabi", "config.jsonc"),
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

function client(options: object = {}): ApiClient {
  const config = GlobalConfigSchema.parse({
    model: "qwen",
    providers: {
      substratum: { enabled: true, url: CLOUD },
      ollama: { mode: "local", nodes: [{ name: "n", url: OLLAMA, priority: 1 }] },
    },
  });
  return new ApiClient({ ...config, ...options });
}

const ask = (c: ApiClient) => c.chatWithTools([{ role: "user", content: "SECRETO" }], []);
const configPath = () => join(dir, "home", ".wabisabi", "config.jsonc");
const toCloud = () => urls.filter((u) => u.startsWith(CLOUD));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wabisabi-privacy-"));
  urls = [];
  ollamaUp = true;
  savedPrivacy = configManager.getGlobal().privacy;
  const merged = configManager.getMerged.bind(configManager);
  spies = [
    spyOn(configManager, "getGlobalConfigPath").mockReturnValue(configPath()),
    // Only Substratum, so that "local" is the only thing that can stop it.
    spyOn(configManager, "getMerged").mockImplementation(() => ({ ...merged(), providerStrategy: "cloud" })),
    spyOn(authManager, "getAuthHeaders").mockImplementation(async () => {
      urls.push(`${CLOUD}/refresh`);
      return { Authorization: "Bearer a.b.c" };
    }),
  ];
  // These tests save the level: without the redirection they would change the real one.
  expect(configManager.getGlobalConfigPath()).toBe(configPath());
  mkdirSync(join(dir, "project"));
  configManager.loadProject(join(dir, "project"));
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith(OLLAMA) && !ollamaUp) throw new TypeError("down");
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen" }] });
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    return Response.json({ id: "r", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  // Saving also changes the shared config in memory, which later test files use.
  configManager.setGlobalPrivacy(savedPrivacy);
  for (const spy of spies) spy.mockRestore();
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
  configManager.loadProject(join(dir, "none"));
  rmSync(dir, { recursive: true, force: true });
});

describe('"local" no deja salir la llamada', () => {
  test("sin local, la misma peticion va a Substratum", async () => {
    await ask(client());
    expect(urls).toContain(`${CLOUD}/v1/chat/completions`);
  });

  const sources: [string, () => object][] = [
    ["la opcion", () => ({ privacy: "local" })],
    ["el menu", () => (privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true }), {})],
    ["la configuracion global", () => (writeConfig(join(dir, "home"), { privacy: "local" }), {})],
    ["el proyecto", () => (writeConfig(join(dir, "project"), { privacy: "local" }), {})],
    // Un ajuste invalido descarta la configuracion entera; "local" no puede caer con ella.
    ["una configuracion con otro ajuste invalido", () => (writeConfig(join(dir, "home"), { privacy: "local", model: 7 }), {})],
  ];
  for (const [name, activate] of sources) {
    test(`pedido por ${name}: responde Ollama y no se toca Substratum`, async () => {
      const c = client(activate());
      const res = await ask(c);
      c.destroy();
      expect(res.choices[0]?.message.content).toBe("ok");
      expect(urls).toContain(`${OLLAMA}/v1/chat/completions`);
      expect(toCloud()).toEqual([]);
    });
  }

  test("un proyecto no puede relajar el local del usuario", async () => {
    writeConfig(join(dir, "home"), { privacy: "local" });
    writeConfig(join(dir, "project"), { privacy: "full" });
    configManager.loadProject(join(dir, "project"));
    await ask(client({ privacy: "full" }));
    expect(toCloud()).toEqual([]);
  });

  test("sin Ollama da un error claro, y se recupera cuando vuelve", async () => {
    ollamaUp = false;
    const c = client({ privacy: "local" });
    const res = await ask(c);
    expect(res.id).toBe("error");
    expect(res.choices[0]?.message.content).toContain('privacy is "local"');
    expect(toCloud()).toEqual([]);

    ollamaUp = true;
    expect((await ask(c)).id).toBe("r");
    c.destroy();
  });

  test("activarlo a mitad de sesion corta la siguiente llamada", async () => {
    const c = client();
    await ask(c);
    urls = [];
    privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
    await ask(c);
    c.destroy();
    expect(urls).toContain(`${OLLAMA}/v1/chat/completions`);
    expect(toCloud()).toEqual([]);
  });

  test("forzar Substratum, el modelo auto y los modelos cloud de Ollama se deniegan", async () => {
    for (const options of [{ provider: "substratum" }, { model: "auto" }, { model: "gpt-oss:120b-cloud" }, { model: "glm:cloud" }]) {
      const res = await ask(client({ privacy: "local", ...options }));
      expect(res.id).toBe("error");
      expect(res.choices[0]?.message.content).toContain('privacy is "local"');
    }
    expect(urls.filter((u) => u.endsWith("/chat/completions"))).toEqual([]);
    expect(toCloud()).toEqual([]);
  });

  test("streaming, chat simple, estado, modelos y memoria tampoco salen", async () => {
    const c = client({ privacy: "local", provider: "substratum" });
    await expect(c.chatWithToolsStream([{ role: "user", content: "SECRETO" }], []).next()).rejects.toThrow("Blocked");
    await expect(c.chat("SECRETO")).rejects.toThrow("Blocked");
    await c.detectProvider();
    await c.getProviderStatus();
    await c.listModels();
    expect(await c.soulRemember({ content: "SECRETO" })).toBeNull();
    c.destroy();
    expect(toCloud()).toEqual([]);
  });

  test("el Oraculo y un cortex en la nube de Ollama se deniegan", async () => {
    privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
    await expect(askOracle("SECRETO")).rejects.toThrow('privacy is "local"');
    const cortex = new CortexClient(CortexConfigSchema.parse({ model: "gpt-oss:20b-cloud", endpoint: OLLAMA }));
    expect(await cortex.generate("SECRETO")).toMatchObject({ ok: false, failure: "unavailable" });
    expect(urls).toEqual([]);
  });
});

describe("guardar el nivel", () => {
  const file = configPath;

  test("queda en el fichero, conserva el resto y se aplica al momento", () => {
    writeConfig(join(dir, "home"), { model: "m", propio: 1 });
    expect(configManager.setGlobalPrivacy("local")).toBe(true);
    expect(JSON.parse(readFileSync(file(), "utf-8"))).toEqual({ model: "m", propio: 1, privacy: "local" });
    expect(isLocalOnly()).toBe(true);
    expect(configManager.setGlobalPrivacy("hybrid")).toBe(true);
    expect(isLocalOnly()).toBe(false);
  });

  test.skipIf(process.platform === "win32")("no abre los permisos del fichero, que puede llevar una clave", () => {
    writeConfig(join(dir, "home"), { model: "m" });
    chmodSync(file(), 0o600);
    configManager.setGlobalPrivacy("local");
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  test("una sesion abierta de antes no lo quita al guardar otro ajuste", () => {
    writeConfig(join(dir, "home"), { privacy: "hybrid" });
    const session = new ConfigManager();
    spies.push(spyOn(session, "getGlobalConfigPath").mockReturnValue(file()));
    session.loadGlobal();
    configManager.setGlobalPrivacy("local");
    session.update("temperature", 0.2);
    expect(JSON.parse(readFileSync(file(), "utf-8"))).toMatchObject({ temperature: 0.2, privacy: "local" });
  });

  test("crea el fichero si no existe", () => {
    expect(existsSync(file())).toBe(false);
    expect(configManager.setGlobalPrivacy("local")).toBe(true);
    expect(isLocalOnly()).toBe(true);
  });

  test("con un fichero ilegible avisa y no lo pisa", () => {
    writeConfig(join(dir, "home"), "{ roto");
    expect(configManager.setGlobalPrivacy("local")).toBe(false);
    expect(readFileSync(file(), "utf-8")).toBe("{ roto");
  });
});
