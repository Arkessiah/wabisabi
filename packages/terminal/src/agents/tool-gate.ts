/**
 * What an agent may actually run
 *
 * Offering a model a list of tools does not limit it: it can name one it knows
 * from training, and the registry runs whatever it is asked. So the list is
 * checked again here, before anything executes.
 */

import { readOnlyGitProblem } from "../tools/git-read-only.js";

/** Tools that change files or run commands. */
export const MUTATING_TOOLS = new Set(["write", "edit", "bash"]);

/** An agent that cannot write files must not change the repository either. */
export function isReadOnlyAgent(toolIds: string[]): boolean {
  return !toolIds.some((id) => MUTATING_TOOLS.has(id));
}

/** Why a tool outside the given list may not run, in words for the model, or null. */
export function unlistedToolProblem(toolIds: string[], name: string): string | null {
  if (toolIds.includes(name)) return null;
  return `la herramienta "${name}" no esta disponible aqui; tienes: ${toolIds.join(", ") || "ninguna"}`;
}

/** Why this agent may not make this call, in words for the model, or null. */
export function agentCallProblem(
  toolIds: string[],
  name: string,
  args: Record<string, unknown>,
): string | null {
  const readOnly = isReadOnlyAgent(toolIds);
  const problem = unlistedToolProblem(toolIds, name) ?? (name === "git" && readOnly ? readOnlyGitProblem(args) : null);
  if (!problem || !readOnly) return problem;
  return `${problem}. Este agente es de solo lectura: si hace falta, pide al usuario que pase a BUILD`;
}
