/**
 * VS Code Configuration Bridge
 *
 * Reads VS Code workspace settings and bridges to WabiSabi config.
 * Falls back to ~/.wabisabi/config.jsonc for shared settings.
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { DEFAULT_MAX_SUBAGENTS_PER_MESSAGE } from "@wabisabi/core";
import { isLoopback } from "./privacy";

/**
 * Strip JSON comments (// and /* ... *​/) for JSONC parsing.
 * Respects string literals so URLs like "http://..." are preserved.
 */
function stripJsonComments(text: string): string {
  let result = "";
  let inString = false;
  let escape = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escape) { result += ch; escape = false; continue; }
    if (inString) {
      if (ch === "\\") { escape = true; result += ch; continue; }
      if (ch === '"') inString = false;
      result += ch;
      continue;
    }
    if (ch === '"') { inString = true; result += ch; continue; }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      result += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    result += ch;
  }
  return result;
}

function readConfigFile(dir: string): Record<string, any> | null {
  try {
    return JSON.parse(stripJsonComments(fs.readFileSync(path.join(dir, ".wabisabi", "config.jsonc"), "utf-8")));
  } catch {
    return null;
  }
}

/** Also the CLI's default (packages/terminal/src/config/schema.ts). */
export const DEFAULT_TEMPERATURE = 0.7;

export class WabiSabiConfig {
  private _globalCache: Record<string, any> | null = null;
  private _globalLoaded = false;

  /** @param home Injectable so tests never read the user's real config. */
  constructor(private readonly home: () => string = () => os.homedir()) {}

  // ── VS Code settings ────────────────────────────────────────

  get model(): string {
    return vscode.workspace.getConfiguration("wabisabi").get("model", "")
      || this.getGlobalConfig()?.model
      || "llama3.2";
  }

  /**
   * The model to use when the chat lands on Ollama. Empty means `model`: a
   * cloud-first setup names a Substratum model there, which a local Ollama
   * usually does not have.
   */
  get localModel(): string {
    return vscode.workspace.getConfiguration("wabisabi").get("localModel", "")
      || this.getGlobalConfig()?.localModel
      || "";
  }

  get strategy(): string {
    return vscode.workspace.getConfiguration("wabisabi").get("providerStrategy", "")
      || this.getGlobalConfig()?.providerStrategy
      || "hybrid-local-first";
  }

  get agent(): string {
    return vscode.workspace.getConfiguration("wabisabi").get("defaultAgent", "build");
  }

  /**
   * The VS Code setting when the person set it, else config.jsonc, else 0.7.
   * `get()` would always return the setting's default, hiding config.jsonc, so
   * the explicit values are read with `inspect()`. Out of 0–2 is ignored.
   */
  get temperature(): number {
    const set = vscode.workspace.getConfiguration("wabisabi").inspect<number>("temperature");
    const candidates = [set?.workspaceFolderValue, set?.workspaceValue, set?.globalValue, this.getGlobalConfig()?.temperature];
    const valid = candidates.find((t): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= 2);
    return valid ?? DEFAULT_TEMPERATURE;
  }

  get maxTokens(): number {
    return this.getGlobalConfig()?.maxTokens ?? 4096;
  }

  // ── Provider URLs ───────────────────────────────────────────

  get ollamaUrl(): string {
    const vscodeSetting = vscode.workspace.getConfiguration("wabisabi").get<string>("ollamaUrl", "");
    if (vscodeSetting) return vscodeSetting;
    const global = this.getGlobalConfig();
    return global?.providers?.ollama?.nodes?.[0]?.url ?? "http://localhost:11434";
  }

  /** Never the workspace value: a repo can bring it, and the session is sent there. */
  get substratumUrl(): string {
    const userSetting = vscode.workspace.getConfiguration("wabisabi").inspect<string>("substratumUrl")?.globalValue;
    if (userSetting) return userSetting;
    const global = this.getGlobalConfig();
    return global?.providers?.substratum?.url ?? "https://api.substratum.dev";
  }

  get substratumEnabled(): boolean {
    const global = this.getGlobalConfig();
    return global?.providers?.substratum?.enabled ?? false;
  }

  // ── Privacy ─────────────────────────────────────────────────

  /**
   * Whether the user (~/.wabisabi/config.jsonc) or a project open here asks for
   * "local". Read fresh on every call: `wabisabi privacy --set local` must reach a
   * window that is already open. A project can ask for it, never lift it.
   */
  isLocalOnly(): boolean {
    const dirs = [this.home()];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      // The folder may be a part of the project: its config is in some parent.
      for (let dir = folder.uri.fsPath; ; dir = path.dirname(dir)) {
        dirs.push(dir);
        if (dir === path.dirname(dir)) break;
      }
    }
    return dirs.some((dir) => readConfigFile(dir)?.privacy === "local");
  }

  /**
   * The Ollama to use under "local". A repo can bring `wabisabi.ollamaUrl` in its
   * .vscode/settings.json and call any server "Ollama", so the workspace value only
   * counts when it points to this machine.
   */
  get trustedOllamaUrl(): string {
    if (isLoopback(this.ollamaUrl)) return this.ollamaUrl;
    return vscode.workspace.getConfiguration("wabisabi").inspect<string>("ollamaUrl")?.globalValue
      || readConfigFile(this.home())?.providers?.ollama?.nodes?.[0]?.url
      || "http://localhost:11434";
  }

  // ── Setters ─────────────────────────────────────────────────

  setModel(model: string) {
    vscode.workspace.getConfiguration("wabisabi").update("model", model, true);
  }

  setLocalModel(model: string) {
    vscode.workspace.getConfiguration("wabisabi").update("localModel", model, true);
  }

  setSubstratumUrl(url: string): Thenable<void> {
    return vscode.workspace.getConfiguration("wabisabi").update("substratumUrl", url, true);
  }

  setStrategy(strategy: string) {
    vscode.workspace.getConfiguration("wabisabi").update("providerStrategy", strategy, true);
  }

  setAgent(agent: string) {
    vscode.workspace.getConfiguration("wabisabi").update("defaultAgent", agent, true);
  }

  /**
   * Subagents (the `task` tool) as the CLI configures them, from the GLOBAL
   * ~/.wabisabi/config.jsonc, read fresh. Same defaults as the CLI's schema:
   * allowed unless tools.allowDelegate is false, and maxSubagentsPerMessage
   * (0–16) or 4. They only read, so nothing here asks in a modal.
   */
  subagentSettings(home = os.homedir()): { allowDelegate: boolean; maxPerMessage: number } {
    let parsed: any = null;
    try {
      parsed = JSON.parse(stripJsonComments(fs.readFileSync(path.join(home, ".wabisabi", "config.jsonc"), "utf-8")));
    } catch {
      // No file, or one that does not parse: the defaults.
    }
    const max = parsed?.maxSubagentsPerMessage;
    return {
      allowDelegate: parsed?.tools?.allowDelegate !== false,
      maxPerMessage:
        Number.isInteger(max) && max >= 0 && max <= 16 ? max : DEFAULT_MAX_SUBAGENTS_PER_MESSAGE,
    };
  }

  /**
   * tools.allowFileWrite / tools.allowBash from ~/.wabisabi/config.jsonc, read
   * fresh on every call (the cached copy would keep a revoked permission until
   * reload). Never the project's config: it comes with the repo. A missing or
   * unreadable file grants nothing, so the tool asks.
   */
  toolPermissions(home = os.homedir()): { allowFileWrite?: boolean; allowBash?: boolean } {
    try {
      const raw = fs.readFileSync(path.join(home, ".wabisabi", "config.jsonc"), "utf-8");
      const tools = JSON.parse(stripJsonComments(raw))?.tools;
      return {
        allowFileWrite: tools?.allowFileWrite === true,
        allowBash: tools?.allowBash === true,
      };
    } catch {
      return {};
    }
  }

  // ── Global config reading ───────────────────────────────────

  getGlobalConfig(): Record<string, any> | null {
    if (this._globalLoaded) return this._globalCache;

    const configPath = path.join(this.home(), ".wabisabi", "config.jsonc");
    try {
      if (!fs.existsSync(configPath)) {
        this._globalCache = null;
        return null;
      }
      const raw = fs.readFileSync(configPath, "utf-8");
      this._globalCache = JSON.parse(stripJsonComments(raw));
      this._globalLoaded = true;
      return this._globalCache;
    } catch {
      this._globalCache = null;
      this._globalLoaded = true;
      return null;
    }
  }

  /** Invalidate cached global config (e.g., after settings change). */
  refreshGlobalConfig(): void {
    this._globalLoaded = false;
    this._globalCache = null;
  }
}
