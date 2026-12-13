/**
 * Subagents in the extension (D7, ARK-483): the `task` tool. The loop, roles,
 * read-only tool list and budget are @wabisabi/core's, the same as the CLI's;
 * this module only connects them to the extension's streaming client and its
 * ToolExecutor.
 *
 * Same behaviour as the CLI: allowed unless tools.allowDelegate is false, at
 * most maxSubagentsPerMessage per user message, read-only tools only, never
 * a modal (nothing they run has a side effect).
 *
 * DIFFERENT FROM THE CLI ON PURPOSE: the CLI reads both settings from the
 * merged config (global + the project's .wabisabi/config.jsonc); here only the
 * GLOBAL one counts, as with the tool permissions (config.toolPermissions):
 * a cloned repo must not be able to raise the number of paid calls.
 */
import {
  DEFAULT_SUBAGENT_BUDGET,
  SUBAGENT_ROLES,
  TASK_OBJECTIVE_HINT,
  TASK_OBJECTIVE_MAX,
  TASK_ROLE_HINT,
  TASK_TOOL_DESCRIPTION,
  TASK_TOOL_ID,
  describeSubagent,
  parseTaskArgs,
  runSubagent,
  type SubagentBudget,
  type SubagentChatResponse,
  type SubagentClient,
  type SubagentRole,
} from "@wabisabi/core";
import type { ChatMessage, StreamResult, ToolSpec } from "./llm-client";
import type { ToolResult } from "./tool-executor";

export const TASK_TOOL_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: TASK_TOOL_ID,
    description: TASK_TOOL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", enum: [...SUBAGENT_ROLES], description: TASK_ROLE_HINT },
        objective: { type: "string", minLength: 1, maxLength: TASK_OBJECTIVE_MAX, description: TASK_OBJECTIVE_HINT },
      },
      required: ["role", "objective"],
    },
  },
};

/** The part of LLMClient a subagent streams from. */
export interface StreamingClient {
  streamChat(messages: ChatMessage[], tools?: ToolSpec[], signal?: AbortSignal): AsyncGenerator<unknown, StreamResult>;
}

/**
 * The streaming client as the core loop's client. The text is drained, never
 * shown: a subagent's words reach the chat only through its final answer. A
 * failed request is finish_reason "error", which the loop counts as a failure
 * (never as an empty answer).
 */
export function asSubagentClient(client: StreamingClient, signal?: AbortSignal): SubagentClient<ToolSpec> {
  return {
    async chatWithTools(messages, tools): Promise<SubagentChatResponse> {
      try {
        const gen = client.streamChat(messages as ChatMessage[], tools, signal);
        let step = await gen.next();
        while (!step.done) step = await gen.next();
        const r = step.value;
        if (!r) return failed("The model did not answer.");
        return {
          model: r.servedModel,
          choices: [{ message: { content: r.content || null, tool_calls: r.tool_calls }, finish_reason: r.finish_reason }],
          usage: r.usage ? { total_tokens: r.usage.total_tokens } : undefined,
        };
      } catch (err) {
        return failed(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

function failed(text: string): SubagentChatResponse {
  return { choices: [{ message: { content: text }, finish_reason: "error" }] };
}

export interface SubagentHost {
  /** Read on every call, like the tool permissions. */
  settings(): { allowDelegate: boolean; maxPerMessage: number };
  /** A fresh client for one subagent: its role header and output cap must not touch the chat's. */
  makeClient(role: SubagentRole): StreamingClient;
  /** What the subagent is offered: the read-only tools (read, grep, glob, list). */
  readOnlySpecs(): ToolSpec[];
  /** A read-only tool, run as the SEARCH agent would (no modal). */
  executeReadOnly(name: string, argsJson: string): Promise<ToolResult>;
  projectRoot: string;
  /** No message content: role, model, tokens, steps. */
  onTrace(line: string): void;
  budget?: SubagentBudget;
}

export class SubagentDelegator {
  /** Subagents started for the current message of the user. */
  private started = 0;

  constructor(private host: SubagentHost) {}

  /** Whether to offer the `task` tool at all. */
  offered(): boolean {
    return this.host.settings().allowDelegate;
  }

  /** A new user message gets a fresh allowance. */
  resetForMessage(): void {
    this.started = 0;
  }

  /** Runs one `task` call. Never throws: every outcome is a tool result for the model. */
  async run(argsJson: string, signal?: AbortSignal): Promise<ToolResult> {
    // Everything up to the count happens before any await, so task calls
    // started in parallel see each other against the cap.
    const settings = this.host.settings();
    if (!settings.allowDelegate) {
      return {
        title: "task: not allowed",
        output: "Delegating to a subagent is turned off (tools.allowDelegate is false). Do the work yourself.",
      };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(argsJson || "{}");
    } catch {
      return { title: "task", output: "Error: invalid JSON arguments" };
    }
    const parsed = parseTaskArgs(raw);
    if (!parsed.ok) return { title: "task", output: `Error: ${parsed.error}` };
    const req = parsed.value;
    if (this.started >= settings.maxPerMessage) {
      return {
        title: `task ${req.role} · not started (limit ${settings.maxPerMessage})`,
        output:
          `The ${req.role} subagent failed: the limit of ${settings.maxPerMessage} subagents per message is ` +
          "reached (maxSubagentsPerMessage). Do the rest yourself.",
      };
    }
    this.started++;

    try {
      const r = await runSubagent(req, {
        client: asSubagentClient(this.host.makeClient(req.role), signal),
        toolSpecs: this.host.readOnlySpecs(),
        executeTool: (id, args) => this.host.executeReadOnly(id, JSON.stringify(args)),
        projectRoot: this.host.projectRoot,
        abort: signal,
        budget: this.host.budget ?? DEFAULT_SUBAGENT_BUDGET,
      });
      const line = describeSubagent(r);
      this.host.onTrace(`subagent ${line}`);
      return { title: `task ${line}`, output: r.ok ? r.text : `The ${req.role} subagent failed: ${r.text}` };
    } catch (err) {
      return { title: "task", output: `The ${req.role} subagent failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}
