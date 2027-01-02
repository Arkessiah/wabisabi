/**
 * WabiSabi Configuration Manager
 *
 * Handles global (~/.wabisabi/config.jsonc) and project-level (.wabisabi/config.jsonc) config.
 */

import { readFileSync, mkdirSync, existsSync, statSync } from "fs";
import { join, dirname } from "path";
import { homedir } from "os";
import { usableSubstratumUrl } from "@wabisabi/core";
import { atomicWriteFileSync } from "../utils/atomic-write.js";
import {
  GlobalConfigSchema,
  ProjectConfigSchema,
  ProvidersSchema,
  ToolPermissionsSchema,
  type GlobalConfig,
  type ProjectConfig,
  type MergedConfig,
  type ProvidersConfig,
  type ToolPermissions,
} from "./schema.js";

function stripJsonComments(text: string): string {
  // Remove comments while preserving strings (which may contain // or /*)
  let result = "";
  let i = 0;
  while (i < text.length) {
    // Handle strings (skip their contents)
    if (text[i] === '"') {
      result += '"';
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') {
          result += text[i++]; // escape char
        }
        if (i < text.length) result += text[i++];
      }
      if (i < text.length) result += text[i++]; // closing "
      continue;
    }
    // Line comment
    if (text[i] === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (text[i] === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    result += text[i++];
  }
  return result;
}

function readJsonc(filePath: string): unknown {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf-8");
    return JSON.parse(stripJsonComments(raw));
  } catch {
    return null;
  }
}

/**
 * The parsed project config with just what its file says. Zod fills in the
 * defaults of every missing key, optional ones included, and merged over the
 * user's config those defaults undid it: a project that only set `model` put
 * back tools the user had turned off.
 */
function onlyWritten(parsed: ProjectConfig, raw: unknown): ProjectConfig {
  const written = <T extends object>(value: T, source: unknown) =>
    Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(source as object, key))) as T;
  const config = written(parsed, raw);
  if (config.tools) config.tools = written(config.tools, (raw as ProjectConfig).tools);
  return config;
}

export class ConfigManager {
  private globalConfig: GlobalConfig;
  private projectConfig: ProjectConfig | null = null;
  private projectDir: string | null = null;

  constructor() {
    this.globalConfig = GlobalConfigSchema.parse({});
  }

  /**
   * Migrate legacy config (flat substratum/ollama strings) to providers object.
   * Called before Zod parse. If already migrated, returns as-is.
   */
  private migrateIfNeeded(raw: Record<string, unknown>): Record<string, unknown> {
    if (raw.providers) return raw;

    const substratumUrl = usableSubstratumUrl(raw.substratum as string | undefined);
    const ollamaUrl = (raw.ollama as string) || "http://localhost:11434";

    const migrated = { ...raw };
    migrated.providers = {
      substratum: {
        enabled: Boolean(substratumUrl),
        url: substratumUrl,
        apiKey: raw.apiKey,
      },
      ollama: {
        mode: "local",
        nodes: [{ name: "local", url: ollamaUrl, priority: 5 }],
      },
    };
    return migrated;
  }

  /**
   * Get resolved providers config (always available, migrated from legacy if needed).
   */
  getProviders(): ProvidersConfig {
    if (this.globalConfig.providers) {
      return this.globalConfig.providers;
    }
    // Build from legacy fields
    const migrated = this.migrateIfNeeded(this.globalConfig as Record<string, unknown>);
    return ProvidersSchema.parse(migrated.providers);
  }

  getGlobalConfigPath(): string {
    return join(homedir(), ".wabisabi", "config.jsonc");
  }

  getProjectConfigPath(dir: string): string {
    return join(dir, ".wabisabi", "config.jsonc");
  }

  loadGlobal(): GlobalConfig {
    try {
      const path = this.getGlobalConfigPath();
      const data = readJsonc(path);
      if (data && typeof data === "object") {
        const migrated = this.migrateIfNeeded(data as Record<string, unknown>);
        this.globalConfig = GlobalConfigSchema.parse(migrated);
        const substratum = this.globalConfig.providers?.substratum;
        if (substratum && !substratum.url) substratum.enabled = false;
      }
    } catch {
      // Invalid config file - use defaults
    }
    return this.globalConfig;
  }

  loadProject(dir: string): ProjectConfig | null {
    this.projectDir = dir;
    try {
      const path = this.getProjectConfigPath(dir);
      const data = readJsonc(path);
      if (data) {
        this.projectConfig = onlyWritten(ProjectConfigSchema.parse(data), data);
        return this.projectConfig;
      }
    } catch {
      // Invalid project config - ignore
    }
    this.projectConfig = null;
    return null;
  }

  /** Project whose config is loaded, if any. */
  getProjectDir(): string | null {
    return this.projectDir;
  }

  /**
   * The `privacy` value as written in the file, without loading it. Read raw on
   * purpose: an invalid setting elsewhere in the file discards the whole config,
   * and that must not turn "local" off.
   */
  readPrivacy(scope: "global" | "project", dir = this.projectDir): unknown {
    if (scope === "project" && !dir) return undefined;
    const data = readJsonc(scope === "global" ? this.getGlobalConfigPath() : this.getProjectConfigPath(dir!));
    return data && typeof data === "object" ? (data as Record<string, unknown>).privacy : undefined;
  }

  /**
   * Save the privacy level for every project. Returns false when it could not be
   * saved, unlike `save`: the user must not believe "local" is on when it is not.
   */
  setGlobalPrivacy(level: GlobalConfig["privacy"]): boolean {
    const path = this.getGlobalConfigPath();
    const data = readJsonc(path);
    // Unreadable: rewriting it would lose whatever the user had there.
    if (data === null && existsSync(path)) return false;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // The file may hold an API key, and an atomic write replaces it: keep its mode.
      const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
      atomicWriteFileSync(path, JSON.stringify({ ...(data as object | null), privacy: level }, null, 2), { mode });
    } catch {
      return false;
    }
    this.globalConfig.privacy = level;
    return this.readPrivacy("global") === level;
  }

  /**
   * Global config with the project's on top, except where the code goes: the
   * Substratum address, where the user's session is sent, and the strategy. A cloned
   * repo brings its own config, and it would silently undo what was picked in Ctrl+P.
   *
   * Tool permissions only get tighter: a project may turn a tool off, never on.
   */
  getMerged(): MergedConfig {
    if (!this.projectConfig) return { ...this.globalConfig };
    const merged = { ...this.globalConfig };
    for (const [key, value] of Object.entries(this.projectConfig)) {
      // `substratum` is the address in the legacy flat format.
      if (value !== undefined && key !== "substratum" && key !== "providerStrategy" && key !== "tools") {
        (merged as any)[key] = value;
      }
    }
    const { providers, tools } = this.projectConfig;
    if (tools) {
      const own = ToolPermissionsSchema.parse(this.globalConfig.tools ?? {});
      for (const key of Object.keys(own) as (keyof ToolPermissions)[]) own[key] &&= tools[key] !== false;
      merged.tools = own;
    }
    if (providers) {
      const { url } = this.getProviders().substratum;
      merged.providers = { ...providers, substratum: { ...providers.substratum, url, enabled: providers.substratum.enabled && Boolean(url) } };
    }
    return merged;
  }

  save(scope: "global" | "project"): void {
    try {
      if (scope === "global") {
        const path = this.getGlobalConfigPath();
        mkdirSync(dirname(path), { recursive: true });
        // Security (BAJA-4): Atomic write prevents corruption from crashes mid-write
        // A session opened before `privacy --set local` still holds the old level:
        // saving some other setting must not switch it off.
        if (this.readPrivacy("global") === "local") this.globalConfig.privacy = "local";
        atomicWriteFileSync(path, JSON.stringify(this.globalConfig, null, 2));
      } else if (scope === "project" && this.projectDir) {
        const path = this.getProjectConfigPath(this.projectDir);
        mkdirSync(dirname(path), { recursive: true });
        // Security (BAJA-4): Atomic write prevents corruption from crashes mid-write
        atomicWriteFileSync(
          path,
          JSON.stringify(this.projectConfig || {}, null, 2),
        );
      }
    } catch {
      // Config save failed - non-critical
    }
  }

  /**
   * Update a config value and auto-save.
   */
  update(key: string, value: unknown, scope: "global" | "project" = "global"): void {
    if (scope === "global") {
      (this.globalConfig as any)[key] = value;
      this.save("global");
    } else if (this.projectConfig) {
      (this.projectConfig as any)[key] = value;
      this.save("project");
    }
  }

  getGlobal(): GlobalConfig {
    return { ...this.globalConfig };
  }

  getProject(): ProjectConfig | null {
    return this.projectConfig ? { ...this.projectConfig } : null;
  }
}

export const configManager = new ConfigManager();
