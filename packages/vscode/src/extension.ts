/**
 * WabiSabi VS Code Extension
 *
 * Entry point: registers commands, views, and providers.
 * Shares core logic with @wabisabi/terminal via @wabisabi/core.
 */

import { LOGIN_URL } from "@wabisabi/core";
import * as vscode from "vscode";
import { ChatProvider } from "./chat-provider";
import { AgentsProvider } from "./agents-provider";
import { TasksProvider } from "./tasks-provider";
import { StatusBarManager } from "./status-bar";
import { InlineCompletionProvider } from "./inline-completion";
import { WabiSabiConfig } from "./config";
import { checkFirstRun } from "./onboarding";
import { ModelsProvider, currentModel, listProviderModels, setCurrentModel } from "./models-provider";
import { ProviderManager, type ProviderType } from "./provider-manager";
import { LLMClient } from "./llm-client";
import { askOracle, oracleMarkdown, OracleError } from "./oracle";

const MODELS_RECHECK_MS = 60_000;

let statusBar: StatusBarManager;

export async function activate(context: vscode.ExtensionContext) {
  const config = new WabiSabiConfig();
  // The installed version, so the user can tell which vsix is running.
  const version = String(context.extension?.packageJSON?.version ?? "");
  statusBar = new StatusBarManager(config, version);

  // Chat webview
  const chatProvider = new ChatProvider(context.extensionUri, config, version);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("wabisabi.chat", chatProvider)
  );

  // Agents tree
  const agentsProvider = new AgentsProvider(config);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("wabisabi.agents", agentsProvider)
  );

  // Models tree
  const modelsProvider = new ModelsProvider(config, (visible) => {
    void vscode.commands.executeCommand("setContext", "wabisabi.modelsVisible", visible);
  });
  // Nothing else would notice Substratum coming back (or going away).
  const recheck = setInterval(() => {
    if (vscode.window.state.focused) void modelsProvider.refresh();
  }, MODELS_RECHECK_MS);
  void modelsProvider.refresh();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("wabisabi.models", modelsProvider),
    modelsProvider,
    { dispose: () => clearInterval(recheck) },
    vscode.window.onDidChangeWindowState((e) => {
      if (e.focused) void modelsProvider.refresh();
    }),
    // Also covers edits made in Settings. A new server or strategy means a new list.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("wabisabi")) return;
      const newSource = ["providerStrategy", "substratumUrl", "ollamaUrl"].some((k) =>
        e.affectsConfiguration(`wabisabi.${k}`),
      );
      if (newSource) void modelsProvider.refresh();
      else modelsProvider.redraw();
      statusBar.update();
    }),
  );

  // Tasks tree
  const tasksProvider = new TasksProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("wabisabi.tasks", tasksProvider),
    { dispose: () => tasksProvider.dispose() }
  );

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("wabisabi.open", () => {
      vscode.commands.executeCommand("wabisabi.chat.focus");
    }),

    vscode.commands.registerCommand("wabisabi.settings", () => {
      vscode.commands.executeCommand("workbench.action.openSettings", "wabisabi");
    }),

    vscode.commands.registerCommand("wabisabi.askOracle", async () => {
      const editor = vscode.window.activeTextEditor;
      const selected = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : "";
      const question = await vscode.window.showInputBox({
        prompt: "Ask the Oracle: several models answer, one reasoned synthesis (each model's tokens are charged)",
        value: selected,
        ignoreFocusOut: true,
      });
      if (!question?.trim()) return;

      const provider = new ProviderManager(config).substratumProvider();
      const client = new LLMClient({
        baseUrl: provider.baseUrl,
        model: config.model,
        apiKey: provider.apiKey,
        bearerToken: provider.bearerToken,
        tokenProvider: provider.tokenProvider,
        guard: provider.guard,
      });

      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Oracle", cancellable: true },
        async (progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          let total = 0;
          let done = 0;
          try {
            const answer = await askOracle(
              client,
              question,
              (e) => {
                if (e.type === "start") {
                  total = e.models.length + 1;
                  progress.report({ message: `asking ${e.models.join(", ")}...` });
                } else {
                  done++;
                  progress.report({
                    increment: total ? 100 / total : 0,
                    message: `${e.run.model} ${e.run.ok ? (e.run.truncated ? "answered (cut off)" : "answered") : "failed"} (${done}/${total})`,
                  });
                }
              },
              abort.signal,
            );
            const doc = await vscode.workspace.openTextDocument({
              language: "markdown",
              content: oracleMarkdown(question, answer),
            });
            await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
          } catch (e) {
            if (!(e instanceof OracleError)) throw e;
            if (e.answer) {
              // The run happened: show what it spent.
              const doc = await vscode.workspace.openTextDocument({
                language: "markdown",
                content: oracleMarkdown(question, e.answer),
              });
              await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
            }
            void vscode.window.showErrorMessage(`Oracle: ${e.message}`);
          }
        },
      );
    }),

    vscode.commands.registerCommand("wabisabi.switchAgent", async () => {
      const agents = [
        { label: "BUILD", description: "Write & edit code" },
        { label: "PLAN", description: "Architect & plan" },
        { label: "SEARCH", description: "Find & analyze" },
      ];
      const pick = await vscode.window.showQuickPick(agents, {
        placeHolder: "Select agent",
      });
      if (pick) {
        config.setAgent(pick.label.toLowerCase() as any);
        agentsProvider.refresh();
        statusBar.update();
      }
    }),

    vscode.commands.registerCommand("wabisabi.switchModel", async () => {
      // Offer what the provider actually serves; type a name only when it cannot say.
      const { models, type, problem } = await listProviderModels(config);
      const current = currentModel(config, type);
      const model = models.length
        ? (await vscode.window.showQuickPick(
            models.map((id) => ({ label: id, description: id === current ? "current" : undefined })),
            { placeHolder: "Select model" },
          ))?.label
        : await vscode.window.showInputBox({
            prompt: `Enter model name (${problem?.detail ?? "the provider did not list its models"})`,
            value: current,
          });
      if (model) {
        setCurrentModel(config, model, type);
        statusBar.update();
      }
    }),

    // Models view: a click on a model, and the refresh button.
    vscode.commands.registerCommand("wabisabi.selectModel", (model?: string, type?: ProviderType) => {
      if (model) setCurrentModel(config, model, type);
    }),
    vscode.commands.registerCommand("wabisabi.refreshModels", () =>
      vscode.window.withProgress({ location: { viewId: "wabisabi.models" } }, () => modelsProvider.refresh()),
    ),

    vscode.commands.registerCommand("wabisabi.switchStrategy", async () => {
      const strategies = [
        { label: "local", description: "Ollama only" },
        { label: "cluster", description: "Ollama cluster" },
        { label: "cloud", description: "Substratum cloud" },
        { label: "hybrid-local-first", description: "Local + cloud (recommended)" },
        { label: "hybrid-cloud-first", description: "Cloud + local" },
        { label: "hybrid-full", description: "All providers" },
      ];
      const pick = await vscode.window.showQuickPick(strategies, {
        placeHolder: "Select provider strategy",
      });
      if (pick) {
        config.setStrategy(pick.label);
        statusBar.update();
      }
    }),

    vscode.commands.registerCommand("wabisabi.onboarding", async () => {
      const { runOnboardingVSCode } = await import("./onboarding");
      await runOnboardingVSCode(config);
      agentsProvider.refresh();
      void modelsProvider.refresh();
      statusBar.update();
    }),

    vscode.commands.registerCommand("wabisabi.account", async () => {
      vscode.env.openExternal(vscode.Uri.parse(LOGIN_URL));
    }),

    // Context menu commands
    vscode.commands.registerCommand("wabisabi.explain", () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const selection = editor.document.getText(editor.selection);
      chatProvider.sendMessage(`Explain this code:\n\`\`\`\n${selection}\n\`\`\``);
    }),

    vscode.commands.registerCommand("wabisabi.fix", () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const selection = editor.document.getText(editor.selection);
      chatProvider.sendMessage(`Fix this code:\n\`\`\`\n${selection}\n\`\`\``);
    }),

    vscode.commands.registerCommand("wabisabi.test", () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const selection = editor.document.getText(editor.selection);
      chatProvider.sendMessage(`Generate tests for:\n\`\`\`\n${selection}\n\`\`\``);
    }),

    vscode.commands.registerCommand("wabisabi.review", () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const selection = editor.document.getText(editor.selection);
      chatProvider.sendMessage(`Review this code:\n\`\`\`\n${selection}\n\`\`\``);
    })
  );

  // Inline completions (Copilot-style)
  const inlineProvider = new InlineCompletionProvider(config);
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, inlineProvider)
  );

  // Status bar
  context.subscriptions.push(statusBar);

  // First-run check — non-blocking prompt. Honoured 'Run Setup' kicks the
  // onboarding command which runs in the background; we don't await here so a
  // user cancelling the toast doesn't stall activation. Awaiting it kept the
  // chat view spinning until the toast was answered (a toast that hides into
  // the notification centre never resolves).
  void checkFirstRun(context, config).catch((err) =>
    console.error("WabiSabi first-run check failed:", err)
  );
}

export function deactivate() {
  statusBar?.dispose();
}
