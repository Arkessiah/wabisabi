/**
 * @wabisabi/core
 *
 * Shared core package for the WabiSabi AI coding agent ecosystem.
 * Provides stable type definitions and constants consumed by:
 *   - @wabisabi/terminal  (CLI)
 *   - @wabisabi/vscode    (VS Code extension)
 */

export type {
  ToolResult,
  ToolContext,
  AgentType,
  AgentInfo,
  OllamaNode,
  OllamaProviderConfig,
  SubstratumProviderConfig,
  ProvidersConfig,
  AuthProvider,
  AuthConfig,
  PaletteSection,
  PaletteItem,
  PaletteResult,
} from "./types.js";

export {
  WABISABI_DIR,
  CONFIG_FILE,
  ONBOARDING_MARKER,
  WEB_URL,
  REGISTER_URL,
  LOGIN_URL,
  usableSubstratumUrl,
  DEFAULT_MODEL,
  PROVIDER_STRATEGIES,
} from "./constants.js";

export type { ProviderStrategy } from "./constants.js";

export { checkAccountToken } from "./account.js";

export {
  SUBAGENT_ROLES,
  SUBAGENT_TOOL_IDS,
  SUBAGENT_ROLE_HEADER,
  DEFAULT_MAX_SUBAGENTS_PER_MESSAGE,
  DEFAULT_SUBAGENT_BUDGET,
  TASK_TOOL_ID,
  TASK_OBJECTIVE_MAX,
  TASK_TOOL_DESCRIPTION,
  TASK_ROLE_HINT,
  TASK_OBJECTIVE_HINT,
  parseTaskArgs,
  subagentSystemPrompt,
  runSubagent,
  describeSubagent,
  runToolCallsInOrder,
} from "./subagent.js";

export type {
  SubagentRole,
  SubagentBudget,
  TaskRequest,
  SubagentToolCall,
  SubagentMessage,
  SubagentChatResponse,
  SubagentClient,
  SubagentDeps,
  SubagentReport,
} from "./subagent.js";

export { findGitBash, GIT_BASH_MISSING } from "./shell.js";
