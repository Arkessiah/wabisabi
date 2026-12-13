/**
 * Subagents (D7, ARK-483): the chat model delegates a read-only piece of work
 * with the `task` tool; it runs here, on the user's machine, with its own small
 * tool loop and budget, and comes back as a summary the chat model then uses.
 *
 * The model is not chosen here. Against Substratum the subagent asks for
 * "auto" and names its role (x-substratum-task), and Substratum picks a model
 * sized for that role (D81 of Substratum). Without Substratum it uses the same
 * local model as the chat.
 */
import type { ChatMessage, ChatResponse } from "../clients/api-client.js";
import type { ToolContext, ToolResult, ToolSpec } from "../tools/index.js";

/** Read-only for now (Antonio, 2026-12-13): subagents that write come later. */
export const SUBAGENT_ROLES = ["search", "summarize", "review"] as const;
export type SubagentRole = (typeof SUBAGENT_ROLES)[number];

/** What a subagent may use. Never `task`: a subagent does not delegate again. */
export const SUBAGENT_TOOL_IDS = ["read", "grep", "glob", "list"] as const;

export interface SubagentBudget {
  /** Model calls, each one possibly followed by tool calls. */
  maxIterations: number;
  /** Output tokens per model call. */
  maxTokens: number;
}

export const DEFAULT_SUBAGENT_BUDGET: SubagentBudget = { maxIterations: 8, maxTokens: 4096 };

const ROLE_PROMPTS: Record<SubagentRole, string> = {
  search:
    "Find what the objective asks for in this project. Use the tools to look; do not guess. " +
    "Answer with the findings and the file paths (and lines) they come from.",
  summarize:
    "Read what the objective points to and summarize it. Keep facts, names and paths; drop filler. " +
    "Say what you could not read.",
  review:
    "Review what the objective points to. List concrete problems with file:line and why each is one, " +
    "most important first. Say when you found none. Do not rewrite the code.",
};

export function subagentSystemPrompt(role: SubagentRole, projectRoot: string): string {
  return (
    `You are a ${role} subagent working for another agent, inside the project at ${projectRoot}. ` +
    `You can only read: ${SUBAGENT_TOOL_IDS.join(", ")}. ${ROLE_PROMPTS[role]} ` +
    "Your final message is handed back as your result: make it self-contained and short."
  );
}

/** The part of ApiClient a subagent needs; a fake in tests. */
export interface SubagentClient {
  chatWithTools(messages: ChatMessage[], tools: ToolSpec[]): Promise<ChatResponse>;
}

export interface SubagentDeps {
  client: SubagentClient;
  toolSpecs: ToolSpec[];
  executeTool(id: string, args: unknown, ctx: ToolContext): Promise<ToolResult>;
  projectRoot: string;
  abort?: AbortSignal;
  budget?: SubagentBudget;
}

export interface SubagentReport {
  /** false: it failed, or ran out of budget without an answer. */
  ok: boolean;
  role: SubagentRole;
  /** The subagent's answer, or what went wrong. */
  text: string;
  /** The model that answered (Substratum's choice when routed), if known. */
  model: string | null;
  tokens: number;
  steps: number;
}

export async function runSubagent(
  req: { role: SubagentRole; objective: string },
  deps: SubagentDeps,
): Promise<SubagentReport> {
  const budget = deps.budget ?? DEFAULT_SUBAGENT_BUDGET;
  const allowed = new Set<string>(SUBAGENT_TOOL_IDS);
  const messages: ChatMessage[] = [
    { role: "system", content: subagentSystemPrompt(req.role, deps.projectRoot) },
    { role: "user", content: req.objective },
  ];
  let model: string | null = null;
  let tokens = 0;
  const report = (ok: boolean, text: string, steps: number): SubagentReport => ({
    ok, role: req.role, text, model, tokens, steps,
  });

  for (let step = 1; step <= budget.maxIterations; step++) {
    if (deps.abort?.aborted) return report(false, "Cancelled.", step - 1);

    const res = await deps.client.chatWithTools(messages, deps.toolSpecs);
    const choice = res.choices?.[0];
    model = res.model || model;
    tokens += res.usage?.total_tokens ?? 0;

    // ApiClient turns a failed request into an assistant message with
    // finish_reason "error": that is a failure, never an answer.
    if (!choice || choice.finish_reason === "error") {
      return report(false, choice?.message?.content || "The model did not answer.", step);
    }

    const calls = choice.message.tool_calls ?? [];
    if (calls.length === 0) {
      const text = choice.message.content?.trim();
      return text ? report(true, text, step) : report(false, "The model answered with nothing.", step);
    }

    messages.push({ role: "assistant", content: choice.message.content ?? null, tool_calls: calls });
    for (const call of calls) {
      let output: string;
      if (!allowed.has(call.function.name)) {
        // The model can name a tool it was never offered.
        output = `Error: a ${req.role} subagent can only use ${SUBAGENT_TOOL_IDS.join(", ")}.`;
      } else {
        let args: unknown;
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch {
          args = undefined;
        }
        output =
          args === undefined
            ? "Error: invalid JSON arguments."
            : (await deps.executeTool(call.function.name, args, { projectRoot: deps.projectRoot, abort: deps.abort }))
                .output;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }

  return report(
    false,
    `Stopped after ${budget.maxIterations} steps without a final answer (budget).`,
    budget.maxIterations,
  );
}

/** One line for the chat: who ran, with which model, at what cost. */
export function describeSubagent(r: SubagentReport): string {
  return `${r.role} · ${r.model ?? "unknown model"} · ${r.tokens} tokens · ${r.steps} step${r.steps === 1 ? "" : "s"}${r.ok ? "" : " · failed"}`;
}
