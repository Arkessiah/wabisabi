/**
 * "local" asked for in one process has to hold in another: the goal is created by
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
import { isLocalOnly, withPrivacy } from "../../services/privacy-gate.js";
import { SessionStorage } from "../../session/storage.js";
import { toolRegistry } from "../../tools/index.js";
import { readTool } from "../../tools/read.js";
import type { SessionInfo } from "../../session/types.js";
import { createGoal, describeGoal, restrictGoal, resumeGoalAction } from "../actions.js";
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
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("el objetivo guarda el nivel con el que se pidio", () => {
  test("local se guarda y se ve; sin pedirlo, no aparece", () => {
    expect(create().privacy).toBeUndefined();
    const goal = asLocal(create);
    expect(store.get("s1")?.privacy).toBe("local");
    expect(describeGoal(goal)).toContain("local");
  });

  test("activarlo despues lo restringe; volver a hybrid o reanudar no lo afloja", () => {
    create();
    expect(restrictGoal(store, "s1").ok).toBe(true);
    const stored = store.get("s1")!;
    expect(stored.privacy).toBe("local");
    store.save({ ...stored, status: "paused" });
    resumeGoalAction(store, "s1");
    expect(store.get("s1")).toMatchObject({ status: "active", privacy: "local" });
  });

  test("reanudar en local lo restringe", () => {
    store.save({ ...create(), status: "paused" });
    asLocal(() => resumeGoalAction(store, "s1"));
    expect(store.get("s1")?.privacy).toBe("local");
  });

  test("un ciclo que empezo antes no borra la restriccion al guardar", () => {
    const old = create();
    restrictGoal(store, "s1");
    expect(store.saveIfCurrent({ ...old, turnsUsed: 1 })).toBe(true);
    expect(store.get("s1")).toMatchObject({ turnsUsed: 1, privacy: "local" });
  });

  test("restringir una sesion sin objetivo no crea nada", () => {
    expect(restrictGoal(store, "s1").ok).toBe(false);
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
    expect(await Promise.all([withPrivacy(() => "local", seen), withPrivacy(() => undefined, seen), seen()]))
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
  /** Runs on each model call; what it returns is the tool the model asks for. */
  let onRequest: () => string | undefined;

  beforeEach(async () => {
    urls = [];
    onRequest = () => undefined;
    toolRegistry.register(readTool);
    mkdirSync(join(dir, "project"));
    writeFileSync(join(dir, "project", "package.json"), "{}");
    storage = new SessionStorage(join(dir, "sessions"));
    await storage.save(session(join(dir, "project")));
    const merged = configManager.getMerged();
    spies = [
      spyOn(authManager, "getAuthHeaders").mockResolvedValue({}),
      spyOn(configManager, "getGlobalConfigPath").mockReturnValue(join(dir, "sin-config")),
      spyOn(configManager, "getMerged").mockReturnValue({
        ...merged,
        privacy: "hybrid",
        providers: {
          substratum: { enabled: true, url: CLOUD },
          ollama: { mode: "local", nodes: [{ name: "n", url: OLLAMA, priority: 1 }] },
        },
      }),
    ];
    globalThis.fetch = (async (url: string | URL) => {
      urls.push(String(url));
      const chat = String(url).endsWith("/chat/completions");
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

  test("activarlo a mitad de turno corta la siguiente peticion", async () => {
    const goal = create();
    onRequest = () => {
      if (store.get("s1")?.privacy) return undefined;
      restrictGoal(store, "s1");
      return "read";
    };
    await bridge().dispatch(goal);
    expect(chats()).toEqual([`${CLOUD}/v1/chat/completions`, `${OLLAMA}/v1/chat/completions`]);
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
