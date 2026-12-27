/**
 * Reviewing what a writing goal did
 *
 * The goal works in its own worktree and never lands anything by itself: a
 * person looks at the diff and then takes it or throws it away.
 *
 * Taking it leaves the changes **uncommitted** in the user's checkout, so the
 * commit, its message and its hooks stay theirs.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { removeWorktree, runGit, worktreeNames } from "./worktree.js";
import type { SessionGoal } from "./schema.js";

export interface ReviewTarget {
  goal: SessionGoal;
  projectRoot: string;
  /** Injectable for tests. */
  worktreesDir?: string;
}

export interface GoalChanges {
  path: string;
  files: string[];
  diff: string;
  /** Written by the goal but ignored by git, so no diff or patch carries them. */
  ignored: string[];
}

export type ReviewResult<T> = ({ ok: true } & T) | { ok: false; error: string };

async function gitOrThrow(args: string[], cwd: string): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.code !== 0) throw new Error(res.stderr.trim() || `git ${args[0]} fallo`);
  return res.stdout;
}

const DIFF = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color"];
const failure = (error: unknown) => ({
  ok: false as const,
  error: error instanceof Error ? error.message : String(error),
});

const splitPaths = (out: string) => out.split("\0").filter(Boolean);

/** A turn may be writing right now, so nothing is taken or deleted under it. */
function refuseIfActive(goal: SessionGoal): string | null {
  return goal.status === "active" ? "el objetivo sigue activo; pausalo antes (goal pause)" : null;
}

/** Everything the goal changed. Fails when there is no worktree, never returns "nothing" for an error. */
export async function goalChanges(target: ReviewTarget): Promise<ReviewResult<{ changes: GoalChanges }>> {
  const { dir } = worktreeNames(target.goal.id, target.worktreesDir);
  if (!existsSync(dir)) return { ok: false, error: "este objetivo no tiene copia de trabajo que revisar" };
  try {
    // Staged so that new, deleted and binary files all show up in one diff. The
    // index is the worktree's own; the user's is not touched.
    await gitOrThrow(["add", "-A"], dir);
    const files = splitPaths(await gitOrThrow(["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"], dir));
    const ignored = splitPaths(
      await gitOrThrow(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], dir),
    );
    const diff = await gitOrThrow([...DIFF, "HEAD"], dir);
    return { ok: true, changes: { path: dir, files, ignored, diff } };
  } catch (error) {
    return failure(error);
  }
}

/**
 * Why this goal's record can't be replaced or cleared yet, or null.
 * The record is what links a session to its worktree: without it the work would
 * stay on disk with no command able to reach it.
 */
export async function unreviewedWork(target: ReviewTarget): Promise<string | null> {
  const { dir } = worktreeNames(target.goal.id, target.worktreesDir);
  if (!existsSync(dir)) return null;
  const res = await goalChanges(target);
  if (res.ok && res.changes.files.length === 0 && res.changes.ignored.length === 0) {
    // An empty worktree is not work, but it would be orphaned just the same.
    const removed = await discardGoal(target);
    return removed.ok ? null : removed.error;
  }
  return "ese objetivo tiene cambios sin revisar: usa goal diff y luego goal apply o goal discard";
}

/** Bring the changes into the user's checkout, uncommitted. All or nothing. */
export async function applyGoal(
  target: ReviewTarget,
): Promise<ReviewResult<{ files: string[]; keptWorktree?: string }>> {
  const active = refuseIfActive(target.goal);
  if (active) return { ok: false, error: active };

  const res = await goalChanges(target);
  if (!res.ok) return res;
  const { path: worktree, files, ignored } = res.changes;
  if (files.length === 0) return { ok: false, error: "el objetivo no ha cambiado ningun fichero que git siga" };

  const tmp = mkdtempSync(join(tmpdir(), "wabisabi-apply-"));
  // Through a file and not a string: a patch may carry bytes that are not UTF-8.
  const writePatch = async (name: string) => {
    const path = join(tmp, name);
    await gitOrThrow([...DIFF, "--binary", "--full-index", `--output=${path}`, "HEAD"], worktree);
    return path;
  };

  try {
    // From the top: run in a subfolder, `git apply` silently skips the rest.
    const top = (await gitOrThrow(["rev-parse", "--show-toplevel"], target.projectRoot)).trim();
    const dirty = (await gitOrThrow(["status", "--porcelain"], top)).split("\n").filter(Boolean);
    if (dirty.length > 0) {
      const shown = dirty.slice(0, 5).map((l) => l.slice(3)).join(", ");
      const more = dirty.length > 5 ? ` y ${dirty.length - 5} mas` : "";
      return { ok: false, error: `tu copia tiene cambios sin commitear (${shown}${more}); guardalos antes` };
    }

    const patch = await writePatch("goal.patch");
    const applied = await runGit(["apply", "--whitespace=nowarn", patch], top);
    if (applied.code !== 0) {
      return {
        ok: false,
        error: `los cambios no encajan con tu copia actual y no se ha tocado nada: ${applied.stderr.trim()}`,
      };
    }

    // The copy is redundant now, unless something was written meanwhile or it
    // holds files the patch could not carry.
    await gitOrThrow(["add", "-A"], worktree);
    const after = await writePatch("after.patch");
    if (ignored.length === 0 && readFileSync(patch).equals(readFileSync(after))) {
      const removed = await removeWorktree(target.projectRoot, target.goal.id, {
        force: true,
        root: target.worktreesDir,
      });
      if (removed.ok) return { ok: true, files };
    }
    return { ok: true, files, keptWorktree: worktree };
  } catch (error) {
    return failure(error);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Throw the goal's work away: worktree and branch. The caller asks first. */
export async function discardGoal(target: ReviewTarget): Promise<ReviewResult<object>> {
  const active = refuseIfActive(target.goal);
  if (active) return { ok: false, error: active };
  const { dir } = worktreeNames(target.goal.id, target.worktreesDir);
  if (!existsSync(dir)) return { ok: false, error: "este objetivo no tiene copia de trabajo que descartar" };

  const res = await removeWorktree(target.projectRoot, target.goal.id, { force: true, root: target.worktreesDir });
  return res.ok ? { ok: true } : { ok: false, error: res.error ?? "no se pudo borrar la copia" };
}

/** What `goal apply` tells the user, shared by the CLI and the REPL. */
export function describeApplied(files: string[], keptWorktree?: string): string {
  const head = `Cambios en tu copia, sin commitear (${files.length} ficheros): ${files.join(", ")}`;
  return keptWorktree
    ? `${head}\nLa copia del objetivo sigue en ${keptWorktree}: tiene algo que no se ha podido traer. Revisala y usa goal discard.`
    : head;
}

/** What precedes the diff in `goal diff`. */
export function describeChanges(changes: GoalChanges): string {
  const lines = [
    changes.files.length === 0
      ? "Sin cambios que git siga."
      : `Ficheros cambiados (${changes.files.length}): ${changes.files.join(", ")}`,
    `Copia: ${changes.path}`,
  ];
  if (changes.ignored.length > 0) {
    lines.push(`Ignorados por git, goal apply no los trae: ${changes.ignored.join(", ")}`);
  }
  return lines.join("\n");
}
