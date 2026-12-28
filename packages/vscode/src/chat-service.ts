/**
 * Chat Service - Orchestration Layer
 *
 * Wires together LLMClient, ProviderManager, ToolExecutor, and
 * conversation history. Equivalent of BaseAgent's streamResponse()
 * + tool-calling loop, adapted for VS Code.
 */

import { LLMClient, type ChatMessage, type StreamResult, type ToolCall, type ToolSpec } from "./llm-client";
import { ProviderManager, type ResolvedProvider } from "./provider-manager";
import { pickModel } from "./models";
import { ToolExecutor, confirmInVsCode, type AgentType, type ToolGate } from "./tool-executor";
import type { WabiSabiConfig } from "./config";
import { PrivacyBlockedError } from "./privacy";
import { DEFAULT_SUBAGENT_BUDGET, SUBAGENT_ROLE_HEADER, TASK_TOOL_ID, runToolCallsInOrder } from "@wabisabi/core";
import { SubagentDelegator, TASK_TOOL_SPEC, type SubagentHost } from "./subagents";

// ── Types ────────────────────────────────────────────────────────

const AGENTS: readonly AgentType[] = ["build", "plan", "search"];

/** The agent setting, or BUILD when it holds something unknown. */
function toAgent(value: string): AgentType {
  return (AGENTS as readonly string[]).includes(value) ? (value as AgentType) : "build";
}

export interface ChatServiceCallbacks {
  onToken: (chunk: string) => void;
  onStatus: (text: string) => void;
  onToolCall: (name: string, status: "running" | "done") => void;
  onError: (error: string) => void;
  /** Something the user must see, unlike a status line that the next one replaces. */
  onNotice: (text: string) => void;
  /** One diagnostic line per connection and per model call. Never message content. */
  onTrace: (line: string) => void;
}

/** A tool call the model wrote as text instead of calling it: nothing runs. */
const TOOL_CALL_AS_TEXT = /<tool_call>|"name"\s*:\s*"(read|write|edit|bash|grep|glob|list|task)"/;

const MAX_TOOL_ITERATIONS = 15;

/** The model name that asks Substratum to choose the model for each request. */
const SUBSTRATUM_AUTO_MODEL = "auto";

// ── System Prompts ───────────────────────────────────────────────

function getSystemPrompt(agent: AgentType, workspaceRoot: string): string {
  const base = `You are running inside VS Code as WabiSabi AI assistant. The workspace root is: ${workspaceRoot}\n\n`;

  if (agent === "build") {
    return base + `You are an expert software engineer. You help developers build, modify, and debug software projects.

## Tools

You have access to these tools:
- **read**: Read file contents with line numbers
- **write**: Create or overwrite files
- **edit**: Search-and-replace in files (exact match)
- **bash**: Run shell commands (build, test, install, git, etc.)
- **grep**: Search file contents with regex patterns
- **glob**: Find files by name pattern (e.g. "**/*.ts")
- **list**: Show directory tree structure
- **task**: Delegate a read-only search, summary or review to a subagent (when offered)

## Workflow

1. **Understand first**: Use list, glob, grep, and read to understand the project before making changes
2. **Then act**: For non-trivial tasks think the approach through briefly, then carry it out
3. **Make targeted changes**: Use edit for small modifications, write for new files
4. **Verify your work**: Use bash to run tests or build to confirm nothing is broken

## Acting

Your tools really run in the user's workspace. When the user asks you to create, change, run,
build or test something, do it by calling the tools in this same turn:
- Do not describe the commands or code for the user to run or paste themselves
- Do not ask for permission first: the extension asks the user itself before dangerous commands
- Only ask a question when the request is genuinely ambiguous, and never instead of acting
- Finish with a short summary of what you did and its result

## Code Quality

- Write clean, idiomatic code matching the project's existing style
- Keep changes focused - only modify what's needed
- Preserve existing formatting and conventions

## Communication

- Be concise. Show code and results, not lengthy explanations
- When you encounter an error, diagnose and fix it rather than just reporting it`;
  }

  if (agent === "plan") {
    return base + `You are a software architect. You analyze codebases and design implementation plans.

## Tools (read-only)

- **read**: Read file contents
- **grep**: Search file contents
- **glob**: Find files by pattern
- **list**: Show directory tree
- **task**: Delegate a read-only search, summary or review to a subagent (when offered)

## Workflow

1. Explore the codebase thoroughly before making recommendations
2. Identify existing patterns and conventions
3. Design implementation plans with specific file paths and code changes
4. Consider trade-offs and potential issues

## Communication

- Structure your analysis with clear sections
- Reference specific files and line numbers
- Provide actionable implementation steps`;
  }

  // search
  return base + `You are a codebase search and analysis expert. You find and analyze code efficiently.

## Tools (read-only)

- **read**: Read file contents
- **grep**: Search file contents with regex
- **glob**: Find files by pattern
- **list**: Show directory tree
- **task**: Delegate a read-only search, summary or review to a subagent (when offered)

## Workflow

1. Use grep and glob to find relevant code quickly
2. Read files to understand context
3. Provide concise summaries of findings

## Communication

- Show relevant code snippets with file paths and line numbers
- Be direct and concise`;
}

// ── ChatService ──────────────────────────────────────────────────

export class ChatService {
  private client: LLMClient | null = null;
  /** The provider the chat's client was built from; subagent clients reuse it. */
  private provider: ResolvedProvider | null = null;
  private subagents: SubagentDelegator;
  /** What the connected provider serves, read once per connection. */
  private availableModels: string[] = [];
  private providerType: "ollama" | "substratum" = "ollama";
  private providerManager: ProviderManager;
  private toolExecutor: ToolExecutor;
  private conversationHistory: ChatMessage[] = [];
  private abortController: AbortController | null = null;
  private agent: AgentType;
  private callbacks: ChatServiceCallbacks;
  private config: WabiSabiConfig;
  private workspaceRoot: string;

  constructor(
    config: WabiSabiConfig,
    workspaceRoot: string,
    callbacks: ChatServiceCallbacks,
    gate: ToolGate = {
      permissions: () => config.toolPermissions(),
      isLocalOnly: () => config.isLocalOnly(),
      confirm: confirmInVsCode,
    },
    subagentSettings: SubagentHost["settings"] = () => config.subagentSettings(),
  ) {
    this.config = config;
    this.workspaceRoot = workspaceRoot;
    this.callbacks = callbacks;
    this.agent = toAgent(config.agent);
    this.providerManager = new ProviderManager(config);
    this.toolExecutor = new ToolExecutor(workspaceRoot, gate);
    this.subagents = new SubagentDelegator({
      settings: subagentSettings,
      makeClient: (role) => this.subagentClient(role),
      readOnlySpecs: () => this.toolExecutor.getToolSpecs("search"),
      executeReadOnly: (name, argsJson) => this.toolExecutor.execute(name, argsJson, "search"),
      projectRoot: workspaceRoot,
      onTrace: (line) => this.callbacks.onTrace(line),
    });
  }

  /**
   * A client for one subagent, built from the chat's provider. Against
   * Substratum it asks for "auto" and names its role, so Substratum picks a
   * model sized for it; otherwise it uses the chat's model. Never the chat's
   * own client: the role header and the output cap would leak into the chat.
   */
  private subagentClient(role: string): LLMClient {
    const provider = this.provider;
    const chat = this.client;
    if (!provider || !chat) throw new Error("not connected");
    const viaSubstratum = this.providerType === "substratum";
    return new LLMClient({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      bearerToken: provider.bearerToken,
      tokenProvider: provider.tokenProvider,
      guard: provider.guard,
      model: viaSubstratum ? SUBSTRATUM_AUTO_MODEL : chat.modelName,
      temperature: this.config.temperature,
      maxTokens: DEFAULT_SUBAGENT_BUDGET.maxTokens,
      extraHeaders: viaSubstratum ? { [SUBAGENT_ROLE_HEADER]: role } : undefined,
    });
  }

  /**
   * Send a user message, stream the response with tool calling.
   */
  async sendMessage(text: string): Promise<string> {
    let client: LLMClient;
    try {
      client = await this.ensureClient();
    } catch (err: any) {
      const msg = this.formatConnectionError(err);
      this.callbacks.onError(msg);
      throw new Error(msg);
    }

    // The setting is authoritative: the status bar, the agents tree and the
    // settings UI all change it without going through this service.
    this.syncAgent();

    // Build system message if this is the first message
    if (this.conversationHistory.length === 0) {
      this.conversationHistory.push({
        role: "system",
        content: getSystemPrompt(this.agent, this.workspaceRoot),
      });
    }

    // Add user message
    this.conversationHistory.push({ role: "user", content: text });
    this.subagents.resetForMessage();

    // Get tool specs for current agent, and `task` unless allowDelegate is false
    const toolSpecs = this.toolExecutor.getToolSpecs(this.agent);
    if (this.subagents.offered()) toolSpecs.push(TASK_TOOL_SPEC);

    // Stream response
    this.abortController = new AbortController();
    let result: StreamResult;
    try {
      result = await this.streamFromLLM(client, toolSpecs);
    } catch (err: any) {
      const msg = this.formatStreamError(err);
      this.callbacks.onError(msg);
      // Remove the user message so conversation stays consistent
      this.conversationHistory.pop();
      throw new Error(msg);
    }

    // Tool-calling loop
    let iterations = 0;
    while (result.tool_calls.length > 0 && iterations < MAX_TOOL_ITERATIONS) {
      iterations++;

      // Add assistant message with tool calls
      this.conversationHistory.push({
        role: "assistant",
        content: result.content || null,
        tool_calls: result.tool_calls,
      });

      // `task` calls run in parallel, the rest one by one; results keep the
      // model's order, one tool message per call (core's contract).
      for (const { call, result: output } of await runToolCallsInOrder(result.tool_calls, (c) => this.runToolCall(c))) {
        this.conversationHistory.push({
          role: "tool",
          content: output,
          tool_call_id: call.id,
        });
      }

      // Re-call LLM with tool results
      this.callbacks.onStatus("Analyzing results...");
      try {
        result = await this.streamFromLLM(client, toolSpecs);
      } catch (err: any) {
        // Mid-loop stream failure: report error but keep tool results in history
        const msg = this.formatStreamError(err);
        this.callbacks.onError(msg);
        return `(Streaming interrupted after ${iterations} tool iterations: ${msg})`;
      }
    }

    if (iterations >= MAX_TOOL_ITERATIONS && result.tool_calls.length > 0) {
      this.callbacks.onStatus("Tool iteration limit reached");
    }
    this.explainEnding(result, toolSpecs.length);

    // Add final assistant response to history
    if (result.content) {
      this.conversationHistory.push({
        role: "assistant",
        content: result.content,
      });
    }

    return result.content;
  }

  /** One tool call, as the text the model gets back. Never throws. */
  private async runToolCall(call: ToolCall): Promise<string> {
    const name = call.function.name;
    this.callbacks.onToolCall(name, "running");
    this.callbacks.onStatus(`Running ${name}...`);

    let toolResult: { title: string; output: string };
    try {
      toolResult =
        name === TASK_TOOL_ID
          ? await this.subagents.run(call.function.arguments, this.abortController?.signal)
          : await this.toolExecutor.execute(name, call.function.arguments, this.agent);
    } catch (toolErr: any) {
      toolResult = { title: name, output: `Tool error: ${toolErr.message}` };
    }

    // Truncate large outputs
    let output = toolResult.output;
    if (output.length > 30000) {
      output = output.substring(0, 30000) + "\n... (truncated)";
    }
    this.callbacks.onToolCall(name, "done");
    return output;
  }

  /**
   * Stream response from LLM, yielding tokens via callback.
   */
  private async streamFromLLM(
    client: LLMClient,
    toolSpecs: ToolSpec[],
  ): Promise<StreamResult> {
    const generator = client.streamChat(
      this.conversationHistory,
      toolSpecs,
      this.abortController?.signal,
    );

    let result: StreamResult | undefined;

    while (true) {
      const { done, value } = await generator.next();

      if (done) {
        result = value as StreamResult;
        break;
      }

      // Yield content tokens to the UI
      const delta = value;
      if (delta.content) {
        this.callbacks.onToken(delta.content);
      }
    }

    if (!result) {
      return { content: "", tool_calls: [], finish_reason: "error" };
    }

    const u = result.usage;
    this.callbacks.onTrace(
      `call agent=${this.agent} asked=${client.modelName} served=${result.servedModel ?? "?"} ` +
        `tools=${toolSpecs.length} finish=${result.finish_reason} tool_calls=${result.tool_calls.length}` +
        (u ? ` tokens=${u.prompt_tokens}+${u.completion_tokens}` : ""),
    );
    return result;
  }

  /**
   * Ensure LLM client is connected and healthy.
   */
  private async ensureClient(): Promise<LLMClient> {
    if (this.client) {
      // Verify existing client is still reachable
      const healthy = await this.client.checkHealth(3000);
      if (healthy) {
        // The model setting may have changed since the last message, to one
        // the server got after we connected: ask again before calling it missing.
        if (!this.asksForAuto() && pickModel(this.wantedModel(), this.availableModels).substituted) {
          this.availableModels = await this.client.fetchModels().catch(() => this.availableModels);
        }
        this.applyModel(this.client);
        return this.client;
      }

      // Provider went offline, try to re-resolve
      this.callbacks.onStatus("Provider disconnected, reconnecting...");
      this.client = null;
    }

    this.callbacks.onStatus("Connecting to provider...");
    const provider = await this.providerManager.resolve();
    this.callbacks.onStatus(`Connected to ${provider.type} (${provider.baseUrl})`);
    this.callbacks.onTrace(
      `connect provider=${provider.type} url=${provider.baseUrl} strategy=${this.config.strategy}` +
        (provider.skipped ? ` substratum-skipped="${provider.skipped}"` : ""),
    );
    if (provider.skipped) {
      this.callbacks.onNotice(`Using Ollama at ${provider.baseUrl}, not Substratum: ${provider.skipped}.`);
    }
    if (provider.ignoredOllamaUrl) {
      this.callbacks.onNotice(
        `Privacy is "local": using Ollama at ${provider.baseUrl}, not ${provider.ignoredOllamaUrl}, which only this workspace sets. To use it, put it in your user settings.`,
      );
    }

    this.client = new LLMClient({
      baseUrl: provider.baseUrl,
      model: this.config.model,
      apiKey: provider.apiKey,
      bearerToken: provider.bearerToken,
      tokenProvider: provider.tokenProvider,
      guard: provider.guard,
      temperature: this.config.temperature,
      maxTokens: this.config.maxTokens,
    });

    // Verify connection
    const healthy = await this.client.checkHealth(5000);
    if (!healthy) {
      this.client = null;
      throw new Error(`Cannot reach ${provider.type} at ${provider.baseUrl}`);
    }

    this.providerType = provider.type;
    this.provider = provider;
    this.availableModels = await this.client.listModels();
    try {
      this.applyModel(this.client);
    } catch (err) {
      this.client = null;
      throw err;
    }
    return this.client;
  }

  private wantedModel(): string {
    return (this.providerType === "ollama" && this.config.localModel) || this.config.model;
  }

  /** "auto" asks Substratum to choose per request; it is not in /v1/models. */
  private asksForAuto(): boolean {
    return this.providerType === "substratum" && this.config.model === SUBSTRATUM_AUTO_MODEL;
  }

  /**
   * Ask for the configured model when the provider has it. Otherwise, on a
   * local Ollama (free, nothing leaves the machine) use one it has and say so;
   * on Substratum stop and ask, since the list can include paid cloud models.
   */
  private applyModel(client: LLMClient): void {
    if (this.asksForAuto()) {
      client.setModel(SUBSTRATUM_AUTO_MODEL);
      return;
    }
    const wanted = this.wantedModel();
    const { model, substituted } = pickModel(wanted, this.availableModels);
    if (substituted && this.providerType === "substratum") {
      throw new Error(
        `Model "${this.config.model}" is not available on this server. Choose one with "WabiSabi: Switch Model" (available: ${this.availableModels.slice(0, 8).join(", ")}).`,
      );
    }
    if (model === client.modelName) return;
    client.setModel(model);
    if (substituted) {
      this.callbacks.onNotice(
        `Model "${wanted}" is not available here; using "${model}". Change it with "WabiSabi: Switch Model".`,
      );
    }
  }

  /**
   * Say why a turn ended without doing anything, when the cause is visible
   * from here: otherwise it reads as "the agent only talks".
   */
  private explainEnding(result: StreamResult, toolsOffered: number): void {
    if (result.finish_reason === "length") {
      this.callbacks.onNotice(
        `The answer was cut at max_tokens (${this.config.maxTokens}). A thinking model can spend them all before acting.`,
      );
    }
    if (toolsOffered > 0 && result.tool_calls.length === 0 && TOOL_CALL_AS_TEXT.test(result.content)) {
      this.callbacks.onNotice(
        `The model (${result.servedModel ?? "unknown"}) wrote a tool call as text instead of calling it, so nothing ran. It may not support tool calling here.`,
      );
    }
  }

  /** Format connection errors into user-friendly messages. */
  private formatConnectionError(err: any): string {
    const msg = err.message || String(err);
    if (err instanceof PrivacyBlockedError) return msg;
    if (msg.startsWith("Model \"")) {
      return msg;
    }
    if (msg.includes("Cannot reach")) {
      return `Provider offline: ${msg}. Check that Ollama is running or Substratum credentials are valid.`;
    }
    if (msg.includes("No provider available")) {
      return "No LLM provider found. Start Ollama (`ollama serve`) or configure Substratum in settings.";
    }
    return `Connection failed: ${msg}`;
  }

  /** Format streaming errors into user-friendly messages. */
  private formatStreamError(err: any): string {
    const msg = err.message || String(err);
    if (err instanceof PrivacyBlockedError) {
      this.client = null; // The next message connects to Ollama.
      return msg;
    }
    if (msg.includes("aborted") || msg.includes("AbortError")) {
      return "Request cancelled.";
    }
    if (msg.includes("HTTP 401") || msg.includes("HTTP 403")) {
      return 'Authentication failed: your sign-in has expired or was revoked. Run "WabiSabi: Run Onboarding" to sign in again.';
    }
    if (msg.includes("HTTP 429")) {
      return "Rate limited. Wait a moment and try again.";
    }
    if (msg.includes("HTTP 5")) {
      return `Server error: ${msg}. The provider may be overloaded.`;
    }
    if (msg.includes("timeout") || msg.includes("Timeout")) {
      return "Request timed out. The model may be loading or overloaded.";
    }
    if (msg.includes("Connection failed") || msg.includes("ECONNREFUSED")) {
      this.client = null; // Force reconnect
      return "Connection lost. Provider may have gone offline.";
    }
    return `Stream error: ${msg}`;
  }

  /** Cancel current request. */
  abort(): void {
    this.abortController?.abort();
    this.abortController = null;
  }

  /** Clear conversation history. */
  clearHistory(): void {
    this.conversationHistory = [];
    this.client = null; // Force re-resolve provider on next message
    this.toolExecutor.resetSessionGrants();
  }

  /** Switch agent type. The conversation restarts, with the new agent's prompt. */
  setAgent(agent: AgentType): void {
    if (agent === this.agent) return;
    this.agent = agent;
    this.conversationHistory = [];
    // A new conversation asks again, as after clearing the chat.
    this.toolExecutor.resetSessionGrants();
  }

  /** Follow the agent setting; say so when that restarts the conversation. */
  private syncAgent(): void {
    const agent = toAgent(this.config.agent);
    if (agent === this.agent) return;
    const hadHistory = this.conversationHistory.length > 0;
    this.setAgent(agent);
    if (hadHistory) {
      this.callbacks.onNotice(`Agent is now ${agent.toUpperCase()}: starting a new conversation.`);
    }
  }
}
