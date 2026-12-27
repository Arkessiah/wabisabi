/**
 * Which git calls only look
 *
 * Shared by the agents that must not change anything (PLAN, SEARCH) and by
 * unattended turns. Both layers are allowlists, so what git adds later is denied.
 */

/** The tool also commits, pushes and resets: reading takes an allowlist. */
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
function argsProblem(sub: string, raw: unknown): string | null {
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

/** Why this `git` call is not a plain query, or null when it is. */
export function readOnlyGitProblem(args: Record<string, unknown>): string | null {
  const sub = typeof args.subcommand === "string" ? args.subcommand : "";
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
    return `"git ${sub || "?"}" modifica el repositorio; solo puedes usar: ${[...READ_ONLY_GIT_SUBCOMMANDS].join(", ")}`;
  }
  const problem = argsProblem(sub, args.args);
  return problem ? `"git ${sub}": ${problem}` : null;
}
