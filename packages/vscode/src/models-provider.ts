/**
 * Models Tree Data Provider
 *
 * Lists what Substratum serves; a click makes that model the one the chat asks
 * for. The view is hidden while the chat is not connected to Substratum.
 */

import * as vscode from "vscode";
import type { WabiSabiConfig } from "./config";
import { LLMClient } from "./llm-client";
import { sameModel } from "./models";
import { ProviderManager, type ProviderType } from "./provider-manager";

export interface ModelList {
  models: string[];
  type?: ProviderType;
  /** Why the list could not be fetched; `models` is then empty. */
  error?: string;
}

export async function listProviderModels(config: WabiSabiConfig): Promise<ModelList> {
  let type: ProviderType | undefined;
  try {
    const provider = await new ProviderManager(config).resolve();
    type = provider.type;
    const client = new LLMClient({
      baseUrl: provider.baseUrl,
      model: config.model,
      apiKey: provider.apiKey,
      bearerToken: provider.bearerToken,
      tokenProvider: provider.tokenProvider,
      guard: provider.guard,
    });
    return { models: await client.fetchModels(), type };
  } catch (err) {
    return { models: [], type, error: err instanceof Error ? err.message : String(err) };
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

/** Whether the chat would be served by Substratum, and it answered. */
function isConnected(list: ModelList): boolean {
  return list.type === "substratum" && !list.error;
}

export class ModelsProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private list: ModelList = { models: [] };
  private requests = 0;

  /** @param onConnection Told after each check; the view only exists while connected. */
  constructor(
    private readonly config: WabiSabiConfig,
    private readonly onConnection: (connected: boolean) => void,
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
    this.onConnection(isConnected(list));
    if (changed) this.redraw();
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    if (!isConnected(this.list)) return [];
    const { models, type } = this.list;
    if (models.length === 0) return [emptyItem()];
    const current = currentModel(this.config, type);
    return models.map((id) => modelItem(id, sameModel(id, current), type));
  }
}
