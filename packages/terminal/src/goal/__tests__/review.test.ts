/**
 * goal diff / apply / discard on real repositories. What is at stake is the
 * user's checkout and the goal's work: neither may be lost or half-applied.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyGoal, discardGoal, goalChanges, unreviewedWork, type ReviewTarget } from "../review.js";
import { ensureWorktree, worktreeChanges, worktreeNames } from "../worktree.js";
import type { SessionGoal } from "../schema.js";

let base: string;
let repo: string;
let worktreesDir: string;
let n = 0;

const git = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "wabi-review-"));
  repo = join(base, "repo");
  worktreesDir = join(base, "worktrees");
  mkdirSync(join(repo, "pkg"), { recursive: true });
  git(["init", "-q"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(join(repo, "a.txt"), "uno\n");
  writeFileSync(join(repo, "borrar.txt"), "fuera\n");
  writeFileSync(join(repo, "pkg", "b.txt"), "b\n");
  writeFileSync(join(repo, ".gitignore"), "*.log\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function target(status: SessionGoal["status"] = "complete", projectRoot = repo): ReviewTarget {
  const goal: SessionGoal = {
    id: `g${++n}`, sessionId: "s1", objective: "o", status,
    tokensUsed: 0, tokensBaseline: 0, tokensCommitted: 0, turnsUsed: 0,
    blockedStreak: 0, auditFailStreak: 0, createdAt: 1, updatedAt: 1,
  };
  return { goal, projectRoot, worktreesDir };
}

async function worktreeFor(t: ReviewTarget): Promise<string> {
  const res = await ensureWorktree(t.projectRoot, t.goal.id, worktreesDir);
  if (!res.ok) throw new Error(res.error);
  return res.path;
}

const errorOf = (r: { ok: boolean; error?: string }) => (r.ok ? "" : r.error ?? "");

describe("goal apply", () => {
  test("trae cambios, altas, bajas y binarios sin commitear, y retira la copia", async () => {
    const t = target();
    const wt = await worktreeFor(t);
    const bytes = Buffer.from([0, 255, 254, 10, 0, 200]);
    writeFileSync(join(wt, "a.txt"), "dos\n");
    writeFileSync(join(wt, "nuevo ñ.txt"), "nuevo\n");
    writeFileSync(join(wt, "latin1.txt"), Buffer.from([0x61, 0xf1, 0x0a]));
    writeFileSync(join(wt, "img.bin"), bytes);
    rmSync(join(wt, "borrar.txt"));

    const res = await applyGoal(t);

    expect(errorOf(res)).toBe("");
    expect(readFileSync(join(repo, "a.txt"), "utf-8")).toBe("dos\n");
    expect(readFileSync(join(repo, "nuevo ñ.txt"), "utf-8")).toBe("nuevo\n");
    expect(readFileSync(join(repo, "latin1.txt"))).toEqual(Buffer.from([0x61, 0xf1, 0x0a]));
    expect(readFileSync(join(repo, "img.bin"))).toEqual(bytes);
    expect(existsSync(join(repo, "borrar.txt"))).toBe(false);
    expect(git(["log", "--format=%s"])).toBe("base");
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
    expect(existsSync(wt)).toBe(false);
    expect(git(["branch", "--list", "wabisabi/*"])).toBe("");
  });

  test("se niega con cambios sin commitear y no toca nada", async () => {
    const t = target();
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "a.txt"), "dos\n");
    writeFileSync(join(repo, "mio.txt"), "a medias");

    expect(errorOf(await applyGoal(t))).toContain("mio.txt");
    expect(readFileSync(join(repo, "a.txt"), "utf-8")).toBe("uno\n");
    expect(existsSync(wt)).toBe(true);
  });

  test("si no encaja, no aplica ni la parte que si encajaba", async () => {
    const t = target();
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "a.txt"), "del objetivo\n");
    writeFileSync(join(wt, "nuevo.txt"), "nuevo\n");
    writeFileSync(join(repo, "a.txt"), "del usuario\n");
    git(["commit", "-qam", "usuario"]);

    expect(errorOf(await applyGoal(t))).toContain("no encajan");
    expect(git(["status", "--porcelain"])).toBe("");
    expect(existsSync(join(wt, "nuevo.txt"))).toBe(true);
  });

  test("encaja aunque el usuario haya commiteado otra cosa entretanto", async () => {
    const t = target();
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "a.txt"), "del objetivo\n");
    writeFileSync(join(repo, "otro.txt"), "x\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "usuario"]);

    // Y lo que hizo el usuario no aparece como si lo hubiera borrado el objetivo.
    const seen = await goalChanges(t);
    expect(seen.ok && seen.changes.files).toEqual(["a.txt"]);
    expect(errorOf(await applyGoal(t))).toBe("");
    expect(existsSync(join(repo, "otro.txt"))).toBe(true);
  });

  test("desde un proyecto en subcarpeta trae tambien lo de fuera de ella", async () => {
    const t = target("complete", join(repo, "pkg"));
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "a.txt"), "dos\n");
    writeFileSync(join(wt, "pkg", "b.txt"), "c\n");

    expect(errorOf(await applyGoal(t))).toBe("");
    expect(readFileSync(join(repo, "a.txt"), "utf-8")).toBe("dos\n");
    expect(readFileSync(join(repo, "pkg", "b.txt"), "utf-8")).toBe("c\n");
  });

  test("conserva la copia si tiene ficheros que git ignora", async () => {
    const t = target();
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "a.txt"), "dos\n");
    writeFileSync(join(wt, "notas.log"), "solo aqui\n");

    const res = await applyGoal(t);
    expect(res.ok && res.keptWorktree).toBe(wt);
    expect(existsSync(join(wt, "notas.log"))).toBe(true);
  });

  test("no aplica ni descarta con el objetivo activo", async () => {
    const t = target("active");
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "a.txt"), "dos\n");
    expect(errorOf(await applyGoal(t))).toContain("sigue activo");
    expect(errorOf(await discardGoal(t))).toContain("sigue activo");
    expect(existsSync(wt)).toBe(true);
  });
});

describe("no perder trabajo sin revisar", () => {
  test("avisa si hay cambios, y tambien si solo hay ficheros ignorados", async () => {
    const t = target();
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "notas.log"), "x");
    expect(await unreviewedWork(t)).toContain("sin revisar");
  });

  test("una copia vacia no bloquea y se retira sola", async () => {
    const t = target();
    const wt = await worktreeFor(t);
    expect(await unreviewedWork(t)).toBeNull();
    expect(existsSync(wt)).toBe(false);
  });

  test("sin copia no hay nada que avisar", async () => {
    expect(await unreviewedWork(target())).toBeNull();
  });

  test("una copia ilegible cuenta como trabajo, no como vacia", async () => {
    const t = target();
    const { dir } = worktreeNames(t.goal.id, worktreesDir);
    mkdirSync(dir, { recursive: true });
    expect(await unreviewedWork(t)).toContain("sin revisar");
    expect(existsSync(dir)).toBe(true);
    // Lo mismo para el auditor: un error de git no puede leerse como "no hizo nada".
    expect(worktreeChanges(dir)).rejects.toThrow();
  });

  test("dos objetivos de la misma sesion no comparten copia", async () => {
    const uno = await worktreeFor(target());
    writeFileSync(join(uno, "a.txt"), "del primero\n");
    const dos = await worktreeFor(target());
    expect(readFileSync(join(dos, "a.txt"), "utf-8")).toBe("uno\n");
  });

  test("goal discard borra copia y rama", async () => {
    const t = target("blocked");
    const wt = await worktreeFor(t);
    writeFileSync(join(wt, "a.txt"), "dos\n");
    expect(errorOf(await discardGoal(t))).toBe("");
    expect(existsSync(wt)).toBe(false);
    expect(git(["branch", "--list", "wabisabi/*"])).toBe("");
  });
});
