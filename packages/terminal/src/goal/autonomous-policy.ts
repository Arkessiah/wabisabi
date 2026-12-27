/**
 * What an unattended turn may do
 *
 * Two layers, both allowlists: which tools are offered, and which concrete calls
 * go through. A tool that was not offered is never executed either: a model can
 * name a tool it only knows from training.
 */

import { existsSync, realpathSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve } from "path";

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
 * `git` is useful context for a goal, but the tool also commits, pushes and
 * resets. Under BOTH policies only these subcommands run. `commit` is out even
 * inside the worktree: it runs the repo's hooks, and hooks kept in a versioned
 * folder are files the agent can write, so write + commit would amount to a shell.
 */
export const READ_ONLY_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "branch", "remote"]);

const HISTORY_FLAGS =
  /^(-p|-n|-w|-M|-C|-U\d+|-\d+|--|--(patch|oneline|stat|shortstat|numstat|summary|graph|all|decorate|name-only|name-status|cached|staged|follow|reverse|merges|no-merges|first-parent|ignore-all-space|word-diff|no-color)|--(max-count|since|until|after|before|author|grep|format|pretty|unified|diff-filter)=.*)$/;

const GIT_FLAGS: Record<string, RegExp> = {
  diff: HISTORY_FLAGS,
  log: HISTORY_FLAGS,
  show: HISTORY_FLAGS,
  branch: /^(-a|-r|-v|-vv|--all|--remotes|--list|--show-current)$/,
  remote: /^(-v|--verbose)$/,
};

/**
 * The arguments matter as much as the subcommand: `diff --output=x` writes any
 * file, `diff /a /b` reads outside the repository, `branch -D` and
 * `remote set-url` change it.
 */
function gitArgsProblem(sub: string, raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "argumentos no validos";
  const flags = GIT_FLAGS[sub];
  // `status` ignores its arguments in the tool.
  if (!flags) return null;

  for (const arg of raw.split(/\s+/).filter(Boolean)) {
    if (arg.startsWith("-")) {
      if (!flags.test(arg)) return `el argumento "${arg}" no esta permitido`;
      continue;
    }
    // For these two a bare word is a name to create or an action to run.
    if (sub === "branch" || sub === "remote") return `el argumento "${arg}" no esta permitido`;
    if (/^([/~\\]|[A-Za-z]:[\\/])/.test(arg) || arg.split(/[\\/]/).includes("..")) {
      return `la ruta "${arg}" sale del repositorio`;
    }
  }
  return null;
}

/** Follow symlinks up to the deepest part that exists, so a link cannot point out. */
function realTarget(path: string): string {
  let existing = path;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  return join(realpathSync(existing), relative(existing, path));
}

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
    rel = relative(realpathSync(root), realTarget(resolve(root, filePath)));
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

  if (name === "git") {
    const sub = typeof args.subcommand === "string" ? args.subcommand : "";
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
      return {
        allowed: false,
        why: `"git ${sub || "?"}" modifica el repositorio y no esta disponible sin supervision; ` +
          `solo puedes usar: ${[...READ_ONLY_GIT_SUBCOMMANDS].join(", ")}`,
      };
    }
    const problem = gitArgsProblem(sub, args.args);
    if (problem) return { allowed: false, why: `"git ${sub}": ${problem} sin supervision` };
  }

  if (WRITING_TOOLS.includes(name)) {
    // No root means nobody isolated the turn, so there is nowhere safe to write.
    const problem = context.root ? writeProblem(args.filePath, context.root) : "no hay una copia aislada donde escribir";
    if (problem) return { allowed: false, why: `"${name}" denegado: ${problem}` };
  }

  return { allowed: true };
}
