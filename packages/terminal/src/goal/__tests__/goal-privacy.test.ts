/**
 * What the user picks in one process has to hold in another: the goal is created by
 * the CLI and worked on by the daemon. In every test the config and the daemon's own
 * level stay "hybrid", so the goal's record is the only thing that can block.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { authManager } from "../../auth/index.js";
import { configManager } from "../../config/index.js";
import { CortexClient } from "../../cortex/client.js";
import { CortexConfigSchema } from "../../cortex/schema.js";
import { start } from "../../daemon/index.js";
import { PrivacyLevel, privacyManager } from "../../services/privacy-manager.js";
import { ApiClient } from "../../clients/api-client.js";
import { clearPick, lockLocal, pickModel, pickSources, processChoice, restoreRoute, withChoice } from "../../services/model-route.js";
import { isLocalOnly } from "../../services/privacy-gate.js";
import { SessionManager } from "../../session/index.js";
import { SessionStorage } from "../../session/storage.js";
import { toolRegistry } from "../../tools/index.js";
import { readTool } from "../../tools/read.js";
import type { SessionInfo } from "../../session/types.js";
import { createGoal, describeGoal, resumeGoalAction } from "../actions.js";
import { createAgentBridge } from "../bridge.js";
import type { SessionGoal } from "../schema.js";
import { GoalStore } from "../store.js";
import type { TranscriptFacts } from "../tick.js";

const CLI = join(import.meta.dir, "..", "..", "index.ts");
const DRIVER = join(import.meta.dir, "fixtures", "dispatch-goal.ts");
const CLOUD = "http://substratum.test";
const OLLAMA = "http://ollama.test";
const FACTS = {} as TranscriptFacts;

let dir: string;
let store: GoalStore;
const session = (projectRoot = dir): SessionInfo => ({
  id: "s1", title: "t", projectRoot, model: "m", agent: "build", created: 1, updated: 1,
  messages: [{ role: "assistant", content: "SECRETO", timestamp: 1 }],
});
const asLocal = <T>(fn: () => T): T => {
  privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
  try {
    return fn();
  } finally {
    privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
  }
};
const create = (): SessionGoal => {
  const res = createGoal(store, { session: session(), objective: "x" });
  if (!res.ok) throw new Error(res.error);
  return res.goal;
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "wabi-goal-privacy-")));
  store = new GoalStore(join(dir, "goals"));
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
});
afterEach(() => {
  clearPick();
  privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("el objetivo guarda el nivel con el que se pidio", () => {
  test("local se guarda y se ve; sin pedirlo, no aparece", () => {
    expect(create().privacy).toBeUndefined();
    const goal = asLocal(create);
    expect(store.get("s1")?.privacy).toBe("local");
    expect(describeGoal(goal)).toContain("solo Ollama");
  });

  test("sigue lo que se elige despues, en los dos sentidos", () => {
    create();
    store.setChoice("s1", asLocal(processChoice));
    expect(store.get("s1")?.privacy).toBe("local");
    pickSources(["substratum", "ollama"]);
    pickModel("auto", "substratum");
    store.setChoice("s1", processChoice());
    expect(store.get("s1")?.privacy).toBeUndefined();
    expect(store.get("s1")?.route).toEqual({ sources: ["substratum", "ollama"], model: "auto", source: "substratum" });
    expect(describeGoal(store.get("s1")!)).toContain("Substratum + Ollama · auto");
  });

  test("elegir solo Ollama es lo mismo que --privacy local", () => {
    pickSources(["ollama"]);
    expect(create()).toMatchObject({ privacy: "local", route: { sources: ["ollama"] } });
    // Loosened from the privacy menu, which came last.
    privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
    expect(processChoice()).toEqual({});
  });

  test("reanudar en local lo restringe; sin elegir nada, conserva lo suyo", () => {
    store.save({ ...create(), status: "paused" });
    asLocal(() => resumeGoalAction(store, "s1"));
    expect(store.get("s1")).toMatchObject({ status: "active", privacy: "local" });
    store.save({ ...store.get("s1")!, status: "paused" });
    resumeGoalAction(store, "s1");
    expect(store.get("s1")).toMatchObject({ status: "active", privacy: "local" });
  });

  test("un ciclo que empezo antes no pisa lo elegido mientras tanto", () => {
    const old = create();
    store.setChoice("s1", asLocal(processChoice));
    expect(store.saveIfCurrent({ ...old, turnsUsed: 1 })).toBe(true);
    expect(store.get("s1")).toMatchObject({ turnsUsed: 1, privacy: "local" });
    const local = store.get("s1")!;
    store.setChoice("s1", {});
    store.saveIfCurrent({ ...local, turnsUsed: 2 });
    expect(store.get("s1")?.privacy).toBeUndefined();
  });

  test("elegir en una sesion sin objetivo no crea nada", () => {
    expect(store.setChoice("s1", { privacy: "local" })).toBe(false);
    expect(store.list()).toEqual([]);
  });

  test("un objetivo guardado antes de existir el campo se carga; un nivel ilegible no corre", () => {
    const { privacy: _, ...old } = create();
    const path = join(dir, "goals", "s1.json");
    writeFileSync(path, JSON.stringify(old));
    expect(store.get("s1")?.objective).toBe("x");
    writeFileSync(path, JSON.stringify({ ...old, privacy: "Local" }));
    expect(store.listActive()).toEqual([]);
  });
});

test("el nivel de un trabajo no se filtra a otro que corre a la vez", async () => {
  // Without the user's own config in the way.
  const spy = spyOn(configManager, "readPrivacy").mockReturnValue(undefined);
  try {
    const seen = async () => (await Bun.sleep(5), isLocalOnly());
    expect(await Promise.all([withChoice(() => ({ privacy: "local" }), seen), withChoice(() => ({}), seen), seen()]))
      .toEqual([true, false, false]);
  } finally {
    spy.mockRestore();
  }
});

describe("ninguna peticion del daemon sale a la nube por un objetivo local", () => {
  const realFetch = globalThis.fetch;
  let urls: string[];
  let spies: { mockRestore(): void }[];
  let storage: SessionStorage;
  let down: string;
  let models: string[];
  let sessions: Array<string | null>;
  /** Runs on each model call; what it returns is the tool the model asks for. */
  let onRequest: () => string | undefined;

  beforeEach(async () => {
    urls = [];
    down = "nada";
    models = [];
    sessions = [];
    onRequest = () => undefined;
    toolRegistry.register(readTool);
    mkdirSync(join(dir, "project"));
    writeFileSync(join(dir, "project", "package.json"), "{}");
    storage = new SessionStorage(join(dir, "sessions"));
    await storage.save(session(join(dir, "project")));
    const merged = configManager.getMerged();
    spies = [
      spyOn(authManager, "getAuthHeaders").mockResolvedValue({ Authorization: "Bearer SESION" }),
      spyOn(configManager, "getGlobalConfigPath").mockReturnValue(join(dir, "sin-config")),
      spyOn(configManager, "getMerged").mockReturnValue({
        ...merged,
        privacy: "hybrid",
        providerStrategy: "hybrid-cloud-first",
        providers: {
          substratum: { enabled: true, url: CLOUD },
          ollama: { mode: "local", nodes: [{ name: "n", url: OLLAMA, priority: 1 }] },
        },
      }),
    ];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      urls.push(String(url));
      if (String(url).startsWith(down)) throw new TypeError("down");
      const chat = String(url).endsWith("/chat/completions");
      if (chat) {
        models.push(JSON.parse(String(init?.body)).model);
        sessions.push(new Headers(init?.headers).get("authorization"));
      }
      const tool = chat ? onRequest() : undefined;
      if (tool) {
        const tool_calls = [{ id: "c", type: "function", function: { name: tool, arguments: '{"filePath":"package.json"}' } }];
        return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls } }] });
      }
      return Response.json({
        models: [{ name: "m" }], data: [{ id: "m" }], response: "NO",
        choices: [{ message: { role: "assistant", content: '{"verdict":"continue","note":"n"}' }, finish_reason: "stop" }],
      });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const spy of spies) spy.mockRestore();
    configManager.loadProject(join(dir, "none"));
  });

  const bridge = (cortexModel = "small") =>
    createAgentBridge({
      storage,
      store,
      skillsDir: join(dir, "skills"),
      cortex: new CortexClient(CortexConfigSchema.parse({ model: cortexModel, endpoint: OLLAMA })),
    });
  const chats = () => urls.filter((u) => u.endsWith("/chat/completions"));
  const cloud = () => urls.filter((u) => u.startsWith(CLOUD));
  const settled = (goal: SessionGoal): SessionGoal => ({ ...goal, status: "complete", turnsUsed: 3 });

  const exits: Array<[string, (goal: SessionGoal) => Promise<unknown>]> = [
    ["turno", (goal) => bridge().dispatch(goal)],
    ["auditoria", (goal) => bridge().audit(goal, FACTS)],
    ["cosecha", async (goal) => {
      bridge().onSettled(settled(goal), "complete");
      for (let i = 0; i < 100 && !chats().length; i++) await Bun.sleep(10);
    }],
  ];
  for (const [name, run] of exits) {
    test(`${name}: local solo usa Ollama`, async () => {
      await run(asLocal(create));
      expect(chats().length).toBeGreaterThan(0);
      expect(cloud()).toEqual([]);
    });
    test(`${name}: sin local, la nube sigue disponible`, async () => {
      await run(create());
      expect(cloud()).not.toEqual([]);
    });
  }

  // The real merge, with files: a cloned repo brings its own Substratum address.
  for (const [name, run] of exits) {
    test(`${name}: la sesion va al Substratum del usuario, no al que pone el proyecto`, async () => {
      spies.pop()!.mockRestore();
      const substratum = (url: string) => JSON.stringify({ providers: { substratum: { enabled: true, url } } });
      writeFileSync(join(dir, "sin-config"), substratum(CLOUD));
      mkdirSync(join(dir, "project", ".wabisabi"));
      writeFileSync(join(dir, "project", ".wabisabi", "config.jsonc"), substratum("http://ajeno.test"));
      pickSources(["substratum"]);
      const goal = create();
      clearPick();
      configManager.loadGlobal();
      configManager.loadProject(join(dir, "project"));
      await run(goal);
      expect(chats().length).toBeGreaterThan(0);
      expect(sessions).toContain("Bearer SESION");
      expect(urls.filter((u) => u.includes("ajeno"))).toEqual([]);
    });
  }

  test("activarlo a mitad de turno corta la siguiente peticion", async () => {
    const goal = create();
    onRequest = () => {
      if (store.get("s1")?.privacy) return undefined;
      store.setChoice("s1", { privacy: "local" });
      return "read";
    };
    await bridge().dispatch(goal);
    expect(chats()).toEqual([`${CLOUD}/v1/chat/completions`, `${OLLAMA}/v1/chat/completions`]);
  });

  test("cambiar de modelo a mitad de turno cambia el destino de la siguiente peticion", async () => {
    const goal = create();
    onRequest = () => {
      if (store.get("s1")?.route) return undefined;
      store.setChoice("s1", { route: { sources: ["ollama", "substratum"], model: "otro", source: "ollama" } });
      return "read";
    };
    await bridge().dispatch(goal);
    expect(chats()).toEqual([`${CLOUD}/v1/chat/completions`, `${OLLAMA}/v1/chat/completions`]);
    expect(models).toEqual(["m", "otro"]);
  });

  describe("el modelo elegido decide el destino", () => {
    const ask = async (model: string) => {
      const client = new ApiClient({ ...configManager.getMerged(), model });
      const res = await client.chatWithTools([{ role: "user", content: "SECRETO" }], []);
      client.destroy();
      return res.choices[0]?.message.content ?? "";
    };

    test("con el mismo nombre en los dos sitios, va al que se eligio", async () => {
      for (const [source, base] of [["ollama", OLLAMA], ["substratum", CLOUD]] as const) {
        urls = [];
        pickSources(["substratum", "ollama"]);
        pickModel("m", source);
        await ask("m");
        expect(chats()).toEqual([`${base}/v1/chat/completions`]);
      }
    });

    test("si el elegido no responde da error y no salta al otro, en los dos sentidos", async () => {
      for (const [source, base] of [["ollama", OLLAMA], ["substratum", CLOUD]] as const) {
        urls = [];
        down = base;
        pickSources(["ollama", "substratum"]);
        pickModel("m", source);
        expect(await ask("m")).toStartWith("Error:");
        expect(chats().filter((u) => !u.startsWith(base))).toEqual([]);
      }
    }, 30_000);

    test("al escribir la respuesta poco a poco tampoco salta a otra fuente", async () => {
      down = OLLAMA;
      pickSources(["ollama", "substratum"]);
      pickModel("m", "ollama");
      const client = new ApiClient({ ...configManager.getMerged(), model: "m" });
      const stream = client.chatWithToolsStream([{ role: "user", content: "SECRETO" }], []);
      await expect((async () => { while (!(await stream.next()).done); })()).rejects.toThrow("Ollama");
      client.destroy();
      expect(cloud()).toEqual([]);
    }, 30_000);

    test("solo Substratum no toca Ollama", async () => {
      pickSources(["substratum"]);
      await ask("m");
      expect(urls).toEqual([`${CLOUD}/v1/chat/completions`]);
    });

    test("un nombre escrito a mano se busca en orden; si no esta, o no se sabe, no se envia nada", async () => {
      pickSources(["ollama", "substratum"]);
      await ask("m");
      expect(chats()).toEqual([`${OLLAMA}/v1/chat/completions`]);
      urls = [];
      expect(await ask("no-existe")).toMatch(/no está en Ollama ni en Substratum|is not in Ollama or Substratum/);
      down = OLLAMA;
      expect(await ask("m")).toMatch(/Ollama no responde|Ollama is not responding/);
      expect(chats()).toEqual([]);
    });

    test("el modelo de un subagente se busca aunque el usuario solo eligiera otro modelo", async () => {
      pickModel("elegido", "ollama");
      await ask("m");
      expect(chats()).toEqual([`${CLOUD}/v1/chat/completions`]);
    });

    test("abierto en local, ni el selector ni el menu lo aflojan", async () => {
      lockLocal();
      expect(() => pickSources(["ollama", "substratum"])).toThrow();
      privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
      await ask("m");
      expect(chats()).toEqual([`${OLLAMA}/v1/chat/completions`]);
      expect(processChoice().privacy).toBe("local");
    });

    test("auto sin Substratum se deniega", async () => {
      const res = await withChoice(() => ({ route: { sources: ["ollama"] } }), () => ask("auto"));
      expect(res).toMatch(/Substratum no está marcado|Substratum is not enabled/);
      expect(chats()).toEqual([]);
    });

    test("la sesion de Substratum solo va a Substratum", async () => {
      pickSources(["ollama", "substratum"]);
      for (const source of ["ollama", "substratum"] as const) {
        pickModel("m", source);
        await ask("m");
      }
      expect(sessions).toEqual([null, "Bearer SESION"]);
    });

    test("la config en local manda sobre lo elegido", async () => {
      const spy = spyOn(configManager, "readPrivacy").mockReturnValue("local");
      try {
        pickSources(["substratum"]);
        await ask("m");
        expect(cloud()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    test("una fuente que falla no pasa por una lista vacia", async () => {
      const client = new ApiClient({ ...configManager.getMerged(), model: "m" });
      down = CLOUD;
      expect(await client.listSource("substratum")).toMatchObject({ ok: false });
      expect(await client.listSource("ollama")).toEqual({ ok: true, models: ["m"] });
      client.destroy();
    });
  });

  test("el modelo pequeno tampoco puede ser uno de la nube de Ollama", async () => {
    const audit = (goal: SessionGoal) =>
      createAgentBridge({
        storage, store, auditModel: "small",
        cortex: new CortexClient(CortexConfigSchema.parse({ model: "gpt-oss:120b-cloud", endpoint: OLLAMA })),
      }).audit(goal, FACTS);
    await audit(asLocal(create));
    expect(urls).toEqual([]);
    await audit(create());
    expect(urls).not.toEqual([]);
  });
});

describe("reabrir una sesion", () => {
  const route = { sources: ["substratum", "ollama"], model: "otro", source: "ollama" } as const;

  test("recupera sus fuentes en el mismo orden y su modelo", async () => {
    const sessions = new SessionManager(join(dir, "sessions"));
    const { id } = await sessions.create({ projectRoot: dir, model: "m", agent: "build" });
    expect(await sessions.setRoute({ ...route, sources: [...route.sources] })).toBe(true);
    const reopened = await new SessionManager(join(dir, "sessions")).resume(id);
    expect(restoreRoute(reopened!)).toBe(true);
    expect(processChoice()).toEqual({ route: { ...route, sources: [...route.sources] } });
  });

  test("solo Ollama vuelve a ser local", () => {
    expect(restoreRoute({ route: { sources: ["ollama"] } })).toBe(true);
    expect(isLocalOnly()).toBe(true);
  });

  test("un objetivo abierto manda sobre lo que guardo la sesion", () => {
    restoreRoute({ route }, { privacy: "local" });
    expect(processChoice()).toEqual({ privacy: "local", route: { sources: ["ollama"] } });
  });

  test("--model gana al modelo que usaba", () => {
    restoreRoute({ route }, null, true);
    expect(processChoice().route).toEqual({ sources: ["substratum", "ollama"] });
  });

  test("lo que no se entiende se dice; una sesion antigua no tiene nada que recuperar", () => {
    expect(restoreRoute({ route: { sources: ["otra"] } })).toBe(false);
    expect(restoreRoute({})).toBe(true);
    expect(processChoice()).toEqual({});
  });
});

describe("de un proceso a otro", () => {
  let cloud: ReturnType<typeof Bun.serve>;
  let ollama: ReturnType<typeof Bun.serve>;
  let hits: { cloud: number; ollama: number };

  beforeEach(() => {
    hits = { cloud: 0, ollama: 0 };
    const serve = (name: "cloud" | "ollama") =>
      Bun.serve({
        port: 0,
        hostname: "localhost",
        fetch() {
          hits[name]++;
          return Response.json({
            id: "r", models: [{ name: "m" }], data: [{ id: "m" }],
            choices: [{ index: 0, message: { role: "assistant", content: "hecho" }, finish_reason: "stop" }],
          });
        },
      });
    cloud = serve("cloud");
    ollama = serve("ollama");
    for (const d of ["sessions", "goals"]) mkdirSync(join(dir, ".wabisabi", d), { recursive: true });
    writeFileSync(join(dir, ".wabisabi", "config.jsonc"), JSON.stringify({
      model: "m",
      privacy: "hybrid",
      providerStrategy: "hybrid-cloud-first",
      providers: {
        substratum: { enabled: true, url: `http://localhost:${cloud.port}` },
        ollama: { mode: "local", nodes: [{ name: "n", url: `http://localhost:${ollama.port}`, priority: 1 }] },
      },
    }));
    mkdirSync(join(dir, "p"));
    writeFileSync(join(dir, "p", "package.json"), "{}");
    writeFileSync(join(dir, ".wabisabi", "sessions", "s1.json"), JSON.stringify(session(join(dir, "p"))));
    // macOS keychain: with a HOME that has none, the real one waits for a dialog.
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "security"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(dir, "bin", "security"), 0o755);
  });
  afterEach(() => {
    cloud.stop(true);
    ollama.stop(true);
  });

  async function run(...args: string[]) {
    const proc = Bun.spawn([process.execPath, ...args], {
      cwd: dir,
      env: {
        ...process.env, HOME: dir, USERPROFILE: dir, NO_COLOR: "1",
        PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    return { out, err, code };
  }

  for (const [flags, local] of [[["--privacy", "local"], true], [[], false]] as const) {
    test(`goal set ${flags.join(" ") || "sin opcion"}: el turno ${local ? "no toca" : "usa"} la nube`, async () => {
      const set = await run(CLI, ...flags, "goal", "set", "cambia algo", "-s", "s1");
      expect({ code: set.code, err: set.err }).toEqual({ code: 0, err: "" });
      hits = { cloud: 0, ollama: 0 };
      const turn = await run(DRIVER, "--read-only", "s1");
      expect(turn.err).toBe("");
      expect(hits.cloud > 0).toBe(!local);
      if (local) expect(hits.ollama).toBeGreaterThan(0);
    }, 60_000);
  }

  test("daemon start pasa el nivel al proceso que lanza, solo si es local", async () => {
    const entrypoint = join(dir, "entry.ts");
    const argv = join(dir, "argv.json");
    writeFileSync(entrypoint, `await Bun.write(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)));`);
    const launch = async () => {
      rmSync(argv, { force: true });
      await start({ enabled: true }, { lockPath: join(dir, "d.lock"), entrypoint, timeoutMs: 100 });
      for (let i = 0; i < 200 && !(existsSync(argv) && readFileSync(argv, "utf-8")); i++) await Bun.sleep(25);
      return JSON.parse(readFileSync(argv, "utf-8"));
    };
    expect(await launch()).toEqual(["daemon", "run"]);
    privacyManager.setLevel(PrivacyLevel.LEVEL_1_LOCAL_ONLY, { quiet: true });
    try {
      expect(await launch()).toEqual(["--privacy", "local", "daemon", "run"]);
    } finally {
      privacyManager.setLevel(PrivacyLevel.LEVEL_2_HYBRID, { quiet: true });
    }
  }, 30_000);
});
