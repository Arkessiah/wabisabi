/**
 * Models Tree Data Provider
 *
 * Lists what the active provider serves (Substratum or Ollama); a click makes
 * that model the current one. A provider that serves nothing and one that
 * could not be asked are shown as different things.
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

const PROVIDER_NAMES: Record<ProviderType, string> = { substratum: "Substratum", ollama: "Ollama" };

function modelItem(id: string, active: boolean, type?: ProviderType): vscode.TreeItem {
  const item = new vscode.TreeItem(id, vscode.TreeItemCollapsibleState.None);
  item.description = type && PROVIDER_NAMES[type];
  item.iconPath = new vscode.ThemeIcon(active ? "check" : "circle-outline");
  item.tooltip = active ? `${id} (current)` : `Use ${id}`;
  item.contextValue = "model";
  item.command = { command: "wabisabi.selectModel", title: "Use Model", arguments: [id, type] };
  return item;
}

function messageItem(label: string, icon: string, tooltip: string): vscode.TreeItem {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon(icon);
  item.tooltip = tooltip;
  item.command = { command: "wabisabi.refreshModels", title: "Refresh Models" };
  return item;
}

export class ModelsProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  /** Kept between redraws: moving the check mark must not ask the network again. */
  private list: Promise<ModelList> | null = null;

  constructor(
    private readonly config: WabiSabiConfig,
    private readonly load: (config: WabiSabiConfig) => Promise<ModelList> = listProviderModels,
  ) {}

  /** Redraw with the list already fetched. */
  redraw(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  /** Ask the provider again. */
  refresh(): void {
    this.list = null;
    this.redraw();
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(): Promise<vscode.TreeItem[]> {
    const { models, type, error } = await (this.list ??= this.load(this.config));
    if (error) {
      return [messageItem("Could not list models. Click to retry", "warning", error)];
    }
    if (models.length === 0) {
      const server = type ? PROVIDER_NAMES[type] : "The provider";
      return [
        messageItem(
          `${server} has no models. Click to retry`,
          "info",
          `${server} answered, but it serves no models. Check that its model engine is running.`,
        ),
      ];
    }
    const current = currentModel(this.config, type);
    return models.map((id) => modelItem(id, sameModel(id, current), type));
  }
}
