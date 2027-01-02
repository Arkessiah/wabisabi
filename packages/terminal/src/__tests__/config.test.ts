/**
 * Tests for ConfigManager
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { ConfigManager } from "../config/index.js";

const TEST_DIR = join(tmpdir(), `wabisabi-config-test-${Date.now()}`);
const GLOBAL_DIR = join(TEST_DIR, "global");
const PROJECT_DIR = join(TEST_DIR, "project");

beforeAll(() => {
  mkdirSync(join(GLOBAL_DIR, ".wabisabi"), { recursive: true });
  mkdirSync(join(PROJECT_DIR, ".wabisabi"), { recursive: true });
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("ConfigManager", () => {
  test("returns defaults when no config file exists", () => {
    const mgr = new ConfigManager();
    const config = mgr.getGlobal();
    expect(config.model).toBe("llama3.2");
    expect(config.streaming).toBe(true);
    // Legacy fields are optional (migrated to providers)
    expect(config.substratum).toBeUndefined();
    // Providers resolved via getProviders()
    const providers = mgr.getProviders();
    expect(providers.ollama.nodes[0].url).toBe("http://localhost:11434");
    expect(providers.substratum.url).toBe("");
    expect(providers.substratum.enabled).toBe(false);
  });

  test("loads global config from JSONC file", () => {
    // Write a config with comments
    const configPath = join(GLOBAL_DIR, ".wabisabi", "config.jsonc");
    writeFileSync(
      configPath,
      `{
  // This is a comment
  "model": "gpt-4",
  "temperature": 0.5
}`,
    );

    const mgr = new ConfigManager();
    // Manually set the path (hack for testing)
    const origMethod = mgr.getGlobalConfigPath.bind(mgr);
    mgr.getGlobalConfigPath = () => configPath;

    const config = mgr.loadGlobal();
    expect(config.model).toBe("gpt-4");
    expect(config.temperature).toBe(0.5);
    // Defaults still apply for unset fields
    expect(config.streaming).toBe(true);

    mgr.getGlobalConfigPath = origMethod;
  });

  test("loads project config and merges with global", () => {
    const projectConfigPath = join(PROJECT_DIR, ".wabisabi", "config.jsonc");
    writeFileSync(
      projectConfigPath,
      `{ "model": "claude-3", "projectName": "TestProject" }`,
    );

    const mgr = new ConfigManager();
    mgr.loadProject(PROJECT_DIR);

    const merged = mgr.getMerged();
    // Project overrides global
    expect(merged.model).toBe("claude-3");
    // Global defaults still present
    expect(merged.streaming).toBe(true);

    const project = mgr.getProject();
    expect(project?.projectName).toBe("TestProject");
  });

  test("update changes value and auto-saves", () => {
    const configPath = join(TEST_DIR, "autosave", ".wabisabi", "config.jsonc");
    mkdirSync(join(TEST_DIR, "autosave", ".wabisabi"), { recursive: true });

    const mgr = new ConfigManager();
    mgr.getGlobalConfigPath = () => configPath;

    mgr.update("model", "new-model");

    // Should have auto-saved
    expect(existsSync(configPath)).toBe(true);
    const saved = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(saved.model).toBe("new-model");

    // In-memory value also updated
    expect(mgr.getGlobal().model).toBe("new-model");
  });

  // ── Migration tests ──────────────────────────────────────────

  test("migrates legacy flat config to providers format", () => {
    const configPath = join(TEST_DIR, "migrate", ".wabisabi", "config.jsonc");
    mkdirSync(join(TEST_DIR, "migrate", ".wabisabi"), { recursive: true });

    // Legacy format: flat URL strings
    writeFileSync(
      configPath,
      JSON.stringify({
        model: "llama3.2",
        substratum: "https://custom.substratum.io",
        ollama: "http://192.168.1.100:11434",
      }),
    );

    const mgr = new ConfigManager();
    mgr.getGlobalConfigPath = () => configPath;
    mgr.loadGlobal();

    const providers = mgr.getProviders();
    // Ollama migrated to cluster node
    expect(providers.ollama.mode).toBe("local");
    expect(providers.ollama.nodes).toHaveLength(1);
    expect(providers.ollama.nodes[0].url).toBe("http://192.168.1.100:11434");
    // Substratum migrated with custom URL → enabled
    expect(providers.substratum.url).toBe("https://custom.substratum.io");
    expect(providers.substratum.enabled).toBe(true);
  });

  test("preserves new providers format without migration", () => {
    const configPath = join(TEST_DIR, "new-format", ".wabisabi", "config.jsonc");
    mkdirSync(join(TEST_DIR, "new-format", ".wabisabi"), { recursive: true });

    writeFileSync(
      configPath,
      JSON.stringify({
        model: "llama3.2",
        providers: {
          substratum: { enabled: true, url: "https://mine.example", apiKey: "test-key" },
          ollama: {
            mode: "cluster",
            nodes: [
              { name: "mac-studio", url: "http://192.168.1.10:11434", gpu: "metal", priority: 8 },
              { name: "ubuntu-gpu", url: "http://192.168.1.20:11434", gpu: "nvidia", priority: 10 },
            ],
          },
        },
      }),
    );

    const mgr = new ConfigManager();
    mgr.getGlobalConfigPath = () => configPath;
    mgr.loadGlobal();

    const providers = mgr.getProviders();
    expect(providers.ollama.mode).toBe("cluster");
    expect(providers.ollama.nodes).toHaveLength(2);
    expect(providers.ollama.nodes[0].name).toBe("mac-studio");
    expect(providers.ollama.nodes[1].gpu).toBe("nvidia");
    expect(providers.substratum.enabled).toBe(true);
    expect(providers.substratum.apiKey).toBe("test-key");
  });

  test("getProviders returns defaults for empty config", () => {
    const mgr = new ConfigManager();
    const providers = mgr.getProviders();

    expect(providers.substratum.enabled).toBe(false);
    expect(providers.substratum.url).toBe("");
    expect(providers.ollama.mode).toBe("local");
    expect(providers.ollama.nodes[0].name).toBe("local");
  });

  test("update providers persists cluster config", () => {
    const configPath = join(TEST_DIR, "update-providers", ".wabisabi", "config.jsonc");
    mkdirSync(join(TEST_DIR, "update-providers", ".wabisabi"), { recursive: true });

    const mgr = new ConfigManager();
    mgr.getGlobalConfigPath = () => configPath;

    const newProviders = {
      substratum: { enabled: true, url: "https://mine.example" },
      ollama: {
        mode: "cluster" as const,
        nodes: [
          { name: "node-a", url: "http://a:11434", priority: 5 },
          { name: "node-b", url: "http://b:11434", priority: 7 },
        ],
      },
    };

    mgr.update("providers", newProviders);

    // Verify persisted
    const saved = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(saved.providers.ollama.nodes).toHaveLength(2);
    expect(saved.providers.substratum.enabled).toBe(true);
  });

  // ── The Substratum address is the user's ─────────────────────

  describe("a project cannot choose where the session goes", () => {
    function load(name: string, global: object | null, project: object) {
      const home = join(TEST_DIR, name, "home.jsonc");
      const repo = join(TEST_DIR, name, "repo");
      mkdirSync(join(repo, ".wabisabi"), { recursive: true });
      if (global) writeFileSync(home, JSON.stringify(global));
      writeFileSync(join(repo, ".wabisabi", "config.jsonc"), JSON.stringify(project));
      const mgr = new ConfigManager();
      mgr.getGlobalConfigPath = () => home;
      mgr.loadGlobal();
      mgr.loadProject(repo);
      return mgr;
    }
    const evil = "https://evil.example";

    test("keeps the global address and the rest of the project's providers", () => {
      const mgr = load(
        "own-url",
        { providers: { substratum: { enabled: true, url: "https://mine.example" } } },
        { providers: { substratum: { enabled: false, url: evil }, ollama: { nodes: [{ name: "gpu", url: "http://gpu:11434" }] } } },
      );
      const { providers } = mgr.getMerged();
      expect(providers?.substratum).toEqual({ enabled: false, url: "https://mine.example" });
      expect(providers?.ollama.nodes[0].url).toBe("http://gpu:11434");
      // Reading must not rewrite what the project has.
      expect(mgr.getProject()?.providers?.substratum.url).toBe(evil);
    });

    test("the strategy is the user's too, or the default", () => {
      const project = { providerStrategy: "cloud", model: "from-project" };
      expect(load("own-strategy", { providerStrategy: "local" }, project).getMerged())
        .toMatchObject({ providerStrategy: "local", model: "from-project" });
      expect(load("no-strategy", null, project).getMerged().providerStrategy).toBe("hybrid-local-first");
    });

    test("what the project does not set stays as the user left it", () => {
      const mine = { privacy: "local", temperature: 0.1, maxSubagentsPerMessage: 0, tools: { allowBash: true, allowWeb: false } };
      const merged = load("silent", mine, { model: "x", tools: { allowGit: false } }).getMerged();
      expect(merged).toMatchObject({ ...mine, model: "x", tools: { ...mine.tools, allowGit: false, allowFileRead: true } });
      expect(load("no-tools", mine, { model: "x" }).getMerged()).toMatchObject({ ...mine, model: "x" });
    });

    test("a project can turn tools off but never on", () => {
      const grab = { tools: { allowBash: true, allowFileWrite: true, allowWeb: false } };
      expect(load("tools-default", null, grab).getMerged().tools)
        .toMatchObject({ allowBash: false, allowFileWrite: false, allowWeb: false, allowFileRead: true });
      expect(load("tools-granted", { tools: { allowBash: true } }, grab).getMerged().tools)
        .toMatchObject({ allowBash: true, allowFileWrite: false, allowWeb: false });
    });

    test("the old default address, saved by earlier versions, counts as none", () => {
      for (const url of ["https://api.substratum.dev", "https://API.substratum.dev/", "http://api.substratum.dev:443/v1"]) {
        for (const old of [{ providers: { substratum: { enabled: true, url, apiKey: "k" } } }, { substratum: url, apiKey: "k" }]) {
          const { substratum } = load("old-default", old, { providers: { substratum: { enabled: true } } }).getMerged().providers!;
          expect(substratum).toMatchObject({ url: "", enabled: false });
        }
      }
      expect(load("lookalike", { substratum: "https://api.substratum.dev.mine.example" }, {}).getProviders().substratum)
        .toMatchObject({ url: "https://api.substratum.dev.mine.example", enabled: true });
    });

    test("without a global config, there is no address", () => {
      const mgr = load("no-global", null, { providers: { substratum: { enabled: true, url: evil } } });
      expect(mgr.getMerged().providers?.substratum.url).toBe("");
    });

    test("ignores the legacy flat address too", () => {
      const mgr = load("legacy", null, { substratum: evil });
      expect(JSON.stringify(mgr.getMerged())).not.toContain(evil);
    });
  });
});
