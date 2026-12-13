/**
 * Subagents (D7, ARK-483). The contract — roles, read-only tools, budget, the
 * loop and the parallel ordering — lives in @wabisabi/core, shared with the
 * VS Code extension. This module re-exports it for the CLI.
 */
export {
  SUBAGENT_ROLES,
  SUBAGENT_TOOL_IDS,
  SUBAGENT_ROLE_HEADER,
  DEFAULT_SUBAGENT_BUDGET,
  DEFAULT_MAX_SUBAGENTS_PER_MESSAGE,
  subagentSystemPrompt,
  runSubagent,
  describeSubagent,
  runToolCallsInOrder,
} from "@wabisabi/core";

export type {
  SubagentRole,
  SubagentBudget,
  SubagentClient,
  SubagentDeps,
  SubagentReport,
} from "@wabisabi/core";
