/**
 * Auto-Fix Loop Service
 *
 * Inspired by Karpathy's autoresearch: autonomous loop that
 * iterates on code to fix tests/build errors.
 *
 * Pattern: commit → fix → test → keep/revert
 * - Git as ratchet: only improvements advance HEAD
 * - Experiment log: prevents re-exploring dead ends
 * - Budget: max N attempts before giving up
 */

import { execFileSync, execSync } from "child_process";
import { ramManager, type RamManager } from "../ram/index.js";
import type { ExperimentEntry } from "../ram/schema.js";
import chalk from "chalk";

// ── Types ────────────────────────────────────────────────

export interface AutofixConfig {
  /** Max attempts before stopping (default: 5) */
  maxAttempts: number;
  /** Command to run tests (default: auto-detect) */
  testCommand: string;
  /** Working directory */
  cwd: string;
  /** Timeout per attempt in ms (default: 120000) */
  timeout: number;
}

export interface AutofixResult {
  success: boolean;
  attempts: number;
  experiments: ExperimentEntry[];
  finalMessage: string;
}

interface AttemptResult {
  passed: boolean;
  output: string;
  duration: number;
}

// ── Auto-detect test command ─────────────────────────────

export function detectTestCommand(cwd: string): string {
  try {
    const pkg = execSync("cat package.json", { cwd, encoding: "utf-8" });
    const parsed = JSON.parse(pkg);
    if (parsed.scripts?.test) {
      // Detect package manager
      try {
        execSync("which bun", { stdio: "ignore" });
        return "bun test";
      } catch {
        // fall through
      }
      return "npm test";
    }
  } catch {
    // not a node project
  }

  // Try common patterns
  const commands = [
    { check: "Cargo.toml", cmd: "cargo test" },
    { check: "go.mod", cmd: "go test ./..." },
    { check: "Makefile", cmd: "make test" },
    { check: "pytest.ini", cmd: "pytest" },
    { check: "pyproject.toml", cmd: "python -m pytest" },
  ];

  for (const { check, cmd } of commands) {
    try {
      execSync(`test -f ${check}`, { cwd, stdio: "ignore" });
      return cmd;
    } catch {
      continue;
    }
  }

  return "npm test";
}

// ── Git helpers ──────────────────────────────────────────

/** Arguments go straight to git, never through a shell: the message carries model text. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitError(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr || e.message || "unknown git error").trim().slice(0, 300);
}

function gitCommit(cwd: string, message: string): { hash: string } | { error: string } {
  try {
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", message]);
    return { hash: git(cwd, ["rev-parse", "HEAD"]) };
  } catch (err) {
    return { error: gitError(err) };
  }
}

/**
 * Undo the attempt's own commit and nothing else. Returns the reason if it can't.
 * `--keep` instead of `--hard`: git refuses rather than overwrite edits made
 * while the tests were running.
 */
function gitRevert(cwd: string, hash: string): string | null {
  try {
    if (git(cwd, ["rev-parse", "HEAD"]) !== hash) return "HEAD is no longer the autofix commit";
    git(cwd, ["reset", "--keep", `${hash}~1`]);
    return null;
  } catch (err) {
    return gitError(err);
  }
}

/** Paths with uncommitted changes. Throws if git can't tell. */
function uncommittedChanges(cwd: string): string[] {
  return git(cwd, ["status", "--porcelain"]).split("\n").filter(Boolean);
}

/** Why the loop can't start here, or null. It commits everything and rolls back, so it needs a clean start. */
function cannotStart(cwd: string): string | null {
  try {
    git(cwd, ["rev-parse", "--verify", "HEAD"]);
    const changes = uncommittedChanges(cwd);
    if (changes.length === 0) return null;
    const shown = changes.slice(0, 5).map((c) => c.trim()).join(", ");
    const more = changes.length > 5 ? ` and ${changes.length - 5} more` : "";
    return `Uncommitted changes (${shown}${more}). Commit or stash them first: autofix rolls back failed attempts and could lose them.`;
  } catch (err) {
    return `Autofix needs a git repository with at least one commit (${gitError(err)}).`;
  }
}

// ── Run tests ────────────────────────────────────────────

function runTests(command: string, cwd: string, timeout: number): AttemptResult {
  const start = Date.now();
  try {
    const output = execSync(command, {
      cwd,
      encoding: "utf-8",
      timeout,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return {
      passed: true,
      output: output.slice(-500),
      duration: Date.now() - start,
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const output = (e.stdout || "") + (e.stderr || "") || e.message || "Unknown error";
    return {
      passed: false,
      output: output.slice(-500),
      duration: Date.now() - start,
    };
  }
}

// ── Main Loop ────────────────────────────────────────────

/**
 * Run the auto-fix loop.
 *
 * This is the "ratchet" pattern:
 * 1. Run tests to see current state
 * 2. If passing → done
 * 3. If failing → agent fixes → commit → test → keep/revert
 *
 * The `fixCallback` is called with the test output and must
 * return a description of the fix attempted. The actual fix
 * is done by the agent (BaseAgent calls tools before this returns).
 *
 * Never touches work that isn't its own: it refuses to start with uncommitted
 * changes, and stops (keeping the files) if it can't commit or roll back.
 */
export async function runAutofixLoop(
  config: AutofixConfig,
  fixCallback: (testOutput: string, attempt: number) => Promise<string>,
  logCallback: (message: string) => void,
  ram: Pick<RamManager, "logExperiment" | "wasAlreadyTried"> = ramManager,
): Promise<AutofixResult> {
  const experiments: ExperimentEntry[] = [];
  let attempts = 0;

  const blocked = cannotStart(config.cwd);
  if (blocked) return { success: false, attempts, experiments, finalMessage: blocked };

  logCallback(chalk.bold("\n  Auto-Fix Loop Started"));
  logCallback(chalk.dim(`  Command: ${config.testCommand}`));
  logCallback(chalk.dim(`  Max attempts: ${config.maxAttempts}\n`));

  // Initial test run
  logCallback(chalk.cyan("  [0] Running tests..."));
  const initial = runTests(config.testCommand, config.cwd, config.timeout);

  if (initial.passed) {
    logCallback(chalk.green("  ✓ Tests already passing. Nothing to fix."));
    return {
      success: true,
      attempts: 0,
      experiments,
      finalMessage: "Tests already passing",
    };
  }

  logCallback(chalk.yellow("  ✗ Tests failing. Starting fix loop.\n"));

  while (attempts < config.maxAttempts) {
    attempts++;
    logCallback(chalk.cyan(`  [${attempts}/${config.maxAttempts}] Attempting fix...`));

    // Let the agent fix the code
    const fixDescription = await fixCallback(
      initial.passed ? "" : initial.output,
      attempts,
    );

    // Check if there are changes to commit
    if (uncommittedChanges(config.cwd).length === 0) {
      logCallback(chalk.yellow("  → No changes made. Skipping."));
      const exp = ram.logExperiment({
        description: fixDescription,
        result: "skipped",
        reverted: false,
        duration: 0,
      });
      experiments.push(exp);
      continue;
    }

    // Commit the fix attempt
    const commitMsg = `autofix: attempt ${attempts} - ${fixDescription}`;
    const commit = gitCommit(config.cwd, commitMsg);
    if ("error" in commit) {
      experiments.push(
        ram.logExperiment({
          description: fixDescription,
          result: "crash",
          metric: "commit failed",
          reverted: false,
          duration: 0,
        }),
      );
      return {
        success: false,
        attempts,
        experiments,
        finalMessage: `Could not commit the attempt, so it stopped. Your files keep the changes. Git said: ${commit.error}`,
      };
    }
    const hash = commit.hash.slice(0, 7);

    // Run tests
    logCallback(chalk.dim("  → Running tests..."));
    const result = runTests(config.testCommand, config.cwd, config.timeout);

    if (result.passed) {
      // Success! Keep the commit
      logCallback(chalk.green(`  ✓ Tests passing! Fix committed: ${hash}`));
      const exp = ram.logExperiment({
        description: fixDescription,
        result: "success",
        metric: `tests passed in ${result.duration}ms`,
        commitHash: hash,
        reverted: false,
        duration: result.duration,
      });
      experiments.push(exp);

      return {
        success: true,
        attempts,
        experiments,
        finalMessage: `Fixed in ${attempts} attempt(s). Commit: ${hash}`,
      };
    }

    // Failed — revert the commit
    logCallback(chalk.red(`  ✗ Tests still failing. Reverting ${hash}...`));
    const revertError = gitRevert(config.cwd, commit.hash);

    const exp = ram.logExperiment({
      description: fixDescription,
      result: "fail",
      metric: result.output.slice(-100),
      commitHash: hash,
      reverted: revertError === null,
      duration: result.duration,
    });
    experiments.push(exp);

    if (revertError !== null) {
      return {
        success: false,
        attempts,
        experiments,
        finalMessage: `Could not roll back ${hash}, so it stopped. The commit is still there. Reason: ${revertError}`,
      };
    }

    // Check if same approach was tried before
    const alreadyTried = ram.wasAlreadyTried(fixDescription);
    if (alreadyTried) {
      logCallback(
        chalk.yellow(`  ⚠ Similar fix already tried and failed. Changing strategy.`),
      );
    }
  }

  logCallback(chalk.red(`\n  ✗ Auto-fix exhausted ${config.maxAttempts} attempts.`));

  return {
    success: false,
    attempts,
    experiments,
    finalMessage: `Failed after ${attempts} attempts. Manual intervention needed.`,
  };
}
