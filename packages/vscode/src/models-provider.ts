/**
 * Models Tree Data Provider
 *
 * Lists what Substratum serves; a click makes that model the one the chat asks
 * for. When Substratum should answer and does not, it says why. The view is
 * hidden only while Substratum is not wanted (the chat is on Ollama by choice).
 */

import * as vscode from "vscode";
import type { WabiSabiConfig } from "./config";
import { HttpStatusError, LLMClient } from "./llm-client";
import { sameModel } from "./models";
import { PrivacyBlockedError } from "./privacy";
import {
  NoProviderError,
  ProviderManager,
  problemFromStatus,
  type ProviderType,
  type SubstratumProblem,
} from "./provider-manager";

export interface ModelList {
  models: string[];
  type?: ProviderType;
  /** Why the list could not be fetched; `models` is then empty. */
  error?: string;
  /** Why Substratum is not the one answering, when it should be. */
  problem?: SubstratumProblem;
}

function problemFrom(err: unknown, type?: ProviderType): SubstratumProblem | undefined {
  if (err instanceof NoProviderError) return err.problem;
  if (type !== "substratum" || err instanceof PrivacyBlockedError) return undefined;
  const detail = err instanceof Error ? err.message : String(err);
  return problemFromStatus(err instanceof HttpStatusError ? err.status : 0, detail);
}

export async function listProviderModels(config: WabiSabiConfig): Promise<ModelList> {
  let type: ProviderType | undefined;
  let problem: SubstratumProblem | undefined;
  try {
    const provider = await new ProviderManager(config).resolve();
    type = provider.type;
    problem = provider.problem;
    const client = new LLMClient({
      baseUrl: provider.baseUrl,
      model: config.model,
      apiKey: provider.apiKey,
      bearerToken: provider.bearerToken,
      tokenProvider: provider.tokenProvider,
      guard: provider.guard,
    });
    return { models: await client.fetchModels(), type, ...(problem ? { problem } : {}) };
  } catch (err) {
    problem ??= problemFrom(err, type);
    return { models: [], type, error: err instanceof Error ? err.message : String(err), ...(problem ? { problem } : {}) };
  }
}

/** On Ollama with a local model set, `localModel` is the setting in use. */
function usesLocalModel(config: WabiSabiConfig, type?: ProviderType): boolean {
  return type === "ollama" && !!config.localModel;
}

export function currentModel(config: WabiSabiConfig, type?: ProviderType): string {
  return usesLocalModel(config, type) ? config.localModel : config.model;
}

export function setCurrentModel(config: WabiSabiConfig, model: string, type?: ProviderType): void {
  if (usesLocalModel(config, type)) config.setLocalModel(model);
  else config.setModel(model);
}

function modelItem(id: string, active: boolean, type?: ProviderType): vscode.TreeItem {
  const item = new vscode.TreeItem(id, vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon(active ? "check" : "circle-outline");
  item.tooltip = active ? `${id} (current)` : `Use ${id}`;
  item.contextValue = "model";
  item.command = { command: "wabisabi.selectModel", title: "Use Model", arguments: [id, type] };
  return item;
}

function emptyItem(): vscode.TreeItem {
  const item = new vscode.TreeItem("Substratum has no models. Click to retry", vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon("info");
  item.tooltip = "Substratum answered, but it serves no models. Check that its model engine is running.";
  item.command = { command: "wabisabi.refreshModels", title: "Refresh Models" };
  return item;
}

const PROBLEM_LABEL: Record<SubstratumProblem["kind"], string> = {
  "signed-out": "Not signed in to Substratum",
  rejected: "Substratum session expired or not valid",
  "server-error": "Substratum is failing",
  unreachable: "Substratum is not reachable",
};

function actionItem(label: string, icon: string, command: string): vscode.TreeItem {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon(icon);
  item.command = { command, title: label };
  return item;
}

function problemItems({ kind, detail }: SubstratumProblem): vscode.TreeItem[] {
  const reason = new vscode.TreeItem(PROBLEM_LABEL[kind], vscode.TreeItemCollapsibleState.None);
  reason.iconPath = new vscode.ThemeIcon("warning");
  reason.tooltip = detail;
  const items = [reason, actionItem("Retry", "refresh", "wabisabi.refreshModels")];
  // Only where signing in is the cure: it does nothing for a server that is failing.
  if (kind === "signed-out" || kind === "rejected") {
    items.push(actionItem("Sign in", "sign-in", "wabisabi.onboarding"));
  }
  return items;
}

/** Whether the chat would be served by Substratum, and it answered. */
function isConnected(list: ModelList): boolean {
  return list.type === "substratum" && !list.error;
}

export class ModelsProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private list: ModelList = { models: [] };
  private requests = 0;

  /** @param onVisible Told after each check whether the view has something to show. */
  constructor(
    private readonly config: WabiSabiConfig,
    private readonly onVisible: (visible: boolean) => void,
    private readonly load: (config: WabiSabiConfig) => Promise<ModelList> = listProviderModels,
  ) {}

  /** Redraw with the list already fetched: moving the check mark needs no request. */
  redraw(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  /** Ask the provider again. The old list stays on screen meanwhile. */
  async refresh(): Promise<void> {
    const request = ++this.requests;
    const list = await this.load(this.config);
    // A later refresh (say, for a new server) makes this answer stale.
    if (request !== this.requests) return;
    const changed = JSON.stringify(list) !== JSON.stringify(this.list);
    this.list = list;
    this.onVisible(isConnected(list) || !!list.problem);
    if (changed) this.redraw();
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    if (this.list.problem) return problemItems(this.list.problem);
    if (!isConnected(this.list)) return [];
    const { models, type } = this.list;
    if (models.length === 0) return [emptyItem()];
    const current = currentModel(this.config, type);
    return models.map((id) => modelItem(id, sameModel(id, current), type));
  }
}
