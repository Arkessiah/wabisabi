/**
 * What an unattended turn may do
 *
 * Two layers, both allowlists: which tools are offered, and which concrete calls
 * go through. A tool that was not offered is never executed either: a model can
 * name a tool it only knows from training.
 */

import { isAbsolute, relative, resolve } from "path";
import { readOnlyGitProblem } from "../tools/git-read-only.js";
import { realTarget } from "../tools/path-check.js";

export { READ_ONLY_GIT_SUBCOMMANDS } from "../tools/git-read-only.js";

export type AutonomousToolPolicy = "read-only" | "inherit";

/** Same set the interactive agent gates behind a confirmation prompt. */
export const MUTATING_TOOLS = new Set(["write", "edit", "bash"]);

/** Tools a headless turn may use when nobody can approve anything. */
export const READ_ONLY_TOOLS = ["read", "grep", "glob", "list", "git", "web", "skill"];

/** What `inherit` adds. Only ever used inside the goal's worktree. */
export const WRITING_TOOLS = ["write", "edit"];

/**
 * Never available without supervision, whatever the policy. A worktree separates
 * files, it does not confine a process: a shell can leave the directory, touch
 * the user's checkout or push.
 */
export const NEVER_UNSUPERVISED = new Set(["bash"]);

/**
 * Tools withheld under `read-only` even though they do not touch the filesystem.
 * `web` makes outbound requests, and a model can encode whatever it just read
 * into a URL — supervised that is a visible action, unsupervised it is an
 * exfiltration channel nobody sees. Enable it with `inherit` if you want it.
 */
export const UNSUPERVISED_DENY = new Set(["web"]);

/**
 * Whether an unattended write may land on `filePath`.
 *
 * `.git` is refused because in a worktree it is a plain file saying which
 * repository to use: rewriting it would let the agent pick its own git config,
 * and git config can run commands.
 */
function writeProblem(filePath: unknown, root: string): string | null {
  if (typeof filePath !== "string" || filePath === "") return "falta la ruta del fichero";
  let rel: string;
  try {
    rel = relative(realTarget(root), realTarget(resolve(root, filePath)));
  } catch {
    return `no se puede comprobar la ruta "${filePath}"`;
  }
  if (rel === "" || rel.split(/[\\/]/)[0] === ".." || isAbsolute(rel)) {
    return `"${filePath}" esta fuera de la copia aislada`;
  }
  // Case and trailing dots: macOS and Windows resolve them to the same file.
  if (rel.split(/[\\/]/).some((s) => /^(\.git[. ]*|git~\d+)$/i.test(s))) {
    return `"${filePath}" pertenece a git`;
  }
  return null;
}

/** The tool ids actually offered, given the policy. */
export function allowedToolIds(policy: AutonomousToolPolicy, toolIds?: string[]): string[] {
  const ids = toolIds ?? (policy === "inherit" ? [...READ_ONLY_TOOLS, ...WRITING_TOOLS] : READ_ONLY_TOOLS);
  return ids.filter(
    (id) =>
      !NEVER_UNSUPERVISED.has(id) &&
      (policy === "inherit" || (!MUTATING_TOOLS.has(id) && !UNSUPERVISED_DENY.has(id))),
  );
}

/** Whether a specific call may run. `root` is where the tools operate. */
export function isCallAllowed(
  policy: AutonomousToolPolicy,
  name: string,
  args: Record<string, unknown>,
  context: { offered?: string[]; root?: string } = {},
): { allowed: true } | { allowed: false; why: string } {
  if (!(context.offered ?? allowedToolIds(policy)).includes(name)) {
    return { allowed: false, why: `"${name}" no esta disponible en ejecucion autonoma sin supervision` };
  }

  // Under BOTH policies. `commit` is out even inside the worktree: it runs the
  // repo's hooks, and hooks kept in a versioned folder are files the agent can
  // write, so write + commit would amount to a shell.
  if (name === "git") {
    const problem = readOnlyGitProblem(args);
    if (problem) return { allowed: false, why: `${problem} (sin supervision)` };
  }

  if (WRITING_TOOLS.includes(name)) {
    // No root means nobody isolated the turn, so there is nowhere safe to write.
    const problem = context.root ? writeProblem(args.filePath, context.root) : "no hay una copia aislada donde escribir";
    if (problem) return { allowed: false, why: `"${name}" denegado: ${problem}` };
  }

  return { allowed: true };
}
