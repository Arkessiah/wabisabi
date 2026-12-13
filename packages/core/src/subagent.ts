/**
 * Subagents (D7, ARK-483): the chat model delegates a read-only piece of work
 * with the `task` tool; it runs on the user's machine, with its own small tool
 * loop and budget, and comes back as a summary the chat model then uses.
 *
 * One contract for both surfaces: the CLI (packages/terminal) and the VS Code
 * extension run this same loop with their own client and tools. No I/O here:
 * the client and the tools come in through SubagentDeps.
 *
 * The model is not chosen here. Against Substratum the subagent asks for
 * "auto" and names its role (SUBAGENT_ROLE_HEADER), and Substratum picks a
 * model sized for that role (D81 of Substratum). Without Substratum it uses
 * the same local model as the chat.
 */

/** Read-only for now (Antonio, 2026-12-13): subagents that write come later. */
export const SUBAGENT_ROLES = ["search", "summarize", "review"] as const;
export type SubagentRole = (typeof SUBAGENT_ROLES)[number];

/** What a subagent may use. Never `task`: a subagent does not delegate again. */
export const SUBAGENT_TOOL_IDS = ["read", "grep", "glob", "list"] as const;

/** Sent only to Substratum, with model "auto": the role it routes on. */
export const SUBAGENT_ROLE_HEADER = "x-substratum-task";

/** maxSubagentsPerMessage when the config does not say. */
export const DEFAULT_MAX_SUBAGENTS_PER_MESSAGE = 4;

export interface SubagentBudget {
  /** Model calls, each one possibly followed by tool calls. */
  maxIterations: number;
  /** Output tokens per model call. */
  maxTokens: number;
}

export const DEFAULT_SUBAGENT_BUDGET: SubagentBudget = { maxIterations: 8, maxTokens: 4096 };

// ── The `task` tool, as both surfaces offer it ────────────────────

export const TASK_TOOL_ID = "task";

export const TASK_OBJECTIVE_MAX = 4000;

export const TASK_TOOL_DESCRIPTION =
  "Delegate a self-contained, read-only piece of work to a subagent, which runs on a cheaper model " +
  "chosen for its role and returns a summary. Use it for work that would fill your context: searching " +
  "the codebase (role search), digesting long files (summarize) or checking code for problems (review). " +
  "Give it everything it needs in `objective`: it does not see this conversation. Several task calls in " +
  "one turn run in parallel. Subagents cannot write files or run commands.";

export const TASK_ROLE_HINT = "search | summarize | review";
export const TASK_OBJECTIVE_HINT = "What to do and what to hand back, with the paths or names involved.";

export interface TaskRequest {
  role: SubagentRole;
  objective: string;
}

/**
 * Checks `task` arguments where no schema library does it (the extension).
 * Same limits as the CLI's zod schema.
 */
export function parseTaskArgs(args: unknown): { ok: true; value: TaskRequest } | { ok: false; error: string } {
  if (typeof args !== "object" || args === null) return { ok: false, error: "arguments must be an object" };
  const { role, objective } = args as Record<string, unknown>;
  if (typeof role !== "string" || !(SUBAGENT_ROLES as readonly string[]).includes(role)) {
    return { ok: false, error: `role must be one of ${SUBAGENT_ROLES.join(", ")}` };
  }
  if (typeof objective !== "string" || objective.length < 1 || objective.length > TASK_OBJECTIVE_MAX) {
    return { ok: false, error: `objective must be 1 to ${TASK_OBJECTIVE_MAX} characters` };
  }
  return { ok: true, value: { role: role as SubagentRole, objective } };
}

// ── The loop ──────────────────────────────────────────────────────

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

/** The OpenAI chat shapes the loop needs; each surface's own types fit them. */
export interface SubagentToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface SubagentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: SubagentToolCall[];
  tool_call_id?: string;
}

export interface SubagentChatResponse {
  model?: string;
  choices?: Array<{
    message: { content: string | null; tool_calls?: SubagentToolCall[] };
    finish_reason: string | null;
  }>;
  usage?: { total_tokens?: number };
}

/** The part of a chat client a subagent needs; a fake in tests. */
export interface SubagentClient<Spec = unknown> {
  chatWithTools(messages: SubagentMessage[], tools: Spec[]): Promise<SubagentChatResponse>;
}

export interface SubagentDeps<Spec = unknown> {
  client: SubagentClient<Spec>;
  toolSpecs: Spec[];
  executeTool(id: string, args: unknown, ctx: { projectRoot: string; abort?: AbortSignal }): Promise<{ output: string }>;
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

export async function runSubagent<Spec>(req: TaskRequest, deps: SubagentDeps<Spec>): Promise<SubagentReport> {
  const budget = deps.budget ?? DEFAULT_SUBAGENT_BUDGET;
  const allowed = new Set<string>(SUBAGENT_TOOL_IDS);
  const messages: SubagentMessage[] = [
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

    // Both clients turn a failed request into finish_reason "error": that is
    // a failure, never an answer.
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

/**
 * Runs one turn's tool calls. `task` calls start together, before the rest,
 * so subagents run in parallel; everything else runs one by one, in order
 * (writes must not race). Results keep the model's order, one per call.
 * `run` must not throw: it reports failures as its result.
 */
export async function runToolCallsInOrder<C extends { function: { name: string } }, R>(
  calls: C[],
  run: (call: C) => Promise<R>,
): Promise<Array<{ call: C; result: R }>> {
  // By position, not by id: a server can send calls with an empty or repeated id.
  const parallel = calls.map((c) => (c.function.name === TASK_TOOL_ID ? run(c) : null));
  const out: Array<{ call: C; result: R }> = [];
  for (const [i, call] of calls.entries()) {
    out.push({ call, result: await (parallel[i] ?? run(call)) });
  }
  return out;
}
