/**
 * Git Tool
 *
 * Provides git operations: status, diff, log, commit, branch, add,
 * checkout, stash, show, push, pull, merge, reset, remote, tag, cherry-pick.
 * Wraps git CLI commands with structured output.
 */

import { spawn } from "child_process";
import { existsSync } from "fs";
import { join, resolve } from "path";
import { z } from "zod";
import { isLocalOnly } from "../services/privacy-gate.js";
import { defineTool, validatePathWithinProject } from "./index.js";

const TIMEOUT = 30_000;
const PUSH_PULL_TIMEOUT = 120_000; // Network ops get longer timeout

const ALL_SUBCOMMANDS = [
  "status", "diff", "log", "commit", "branch", "add",
  "checkout", "stash", "show", "push", "pull", "merge",
  "reset", "remote", "tag", "cherry-pick",
] as const;

/** Options that read or write any file, or run a program on this machine. */
const ESCAPING_OPTIONS = [
  "--no-index", "--output", "--file", "--pathspec-from-file",
  "--upload-pack", "--receive-pack", "--exec",
];

/** `-F <file>`, also grouped (`-aF`). Only here: in `log`, -F is --fixed-strings. */
const MESSAGE_FROM_FILE = /^-[a-ln-tv-zA-Z]*F/;

/**
 * Why these arguments would take git out of the project, or null. This tool does
 * not ask before running, so it must not do what `read`, `write` and `bash` cannot.
 */
function escapeProblem(subcommand: string, args: string, projectRoot: string): string | null {
  for (const arg of args.split(/\s+/).filter(Boolean)) {
    if (arg.startsWith("--") && arg !== "--") {
      // Git accepts any unambiguous abbreviation: --upload-p is --upload-pack.
      const name = arg.split("=")[0];
      if (ESCAPING_OPTIONS.some((option) => option.startsWith(name))) return `option "${name}" is not allowed`;
    } else if (arg.startsWith("-")) {
      if ((subcommand === "tag" || subcommand === "merge") && MESSAGE_FROM_FILE.test(arg)) return `option "-F" is not allowed`;
    } else if (subcommand === "diff" && !validatePathWithinProject(resolve(projectRoot, arg), projectRoot).valid) {
      // Given two paths with one outside, `diff` behaves as --no-index on its own.
      return `"${arg}" is outside project root (${projectRoot})`;
    }
  }
  return null;
}

function runGit(
  args: string[],
  cwd: string,
  timeout = TIMEOUT,
  offline = false,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    const proc = spawn("git", args, {
      cwd,
      // No protocol allowed: `remote update`, submodules or a partial clone that
      // fetches what it lacks also use the network. Hooks can still do it on their own.
      env: offline ? { ...process.env, GIT_ALLOW_PROTOCOL: "" } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => proc.kill("SIGTERM"), timeout);

    proc.stdout.on("data", (d: Buffer) => stdout.push(d));
    proc.stderr.on("data", (d: Buffer) => stderr.push(d));

    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdout).toString("utf-8"),
        stderr: Buffer.concat(stderr).toString("utf-8"),
        code: code ?? 1,
      });
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout: "", stderr: err.message, code: 1 });
    });
  });
}

export const gitTool = defineTool("git", {
  description:
    "Run git operations: status, diff, log, commit, branch, add, checkout, push, pull, merge, reset, remote, tag, cherry-pick, stash, show.",
  parameters: z.object({
    subcommand: z
      .enum(ALL_SUBCOMMANDS)
      .describe("The git operation to perform"),
    args: z
      .string()
      .optional()
      .describe("Additional arguments (e.g. file paths, branch name)"),
    message: z
      .string()
      .optional()
      .describe("Commit/tag message"),
  }),
  async execute(params, ctx) {
    const cwd = ctx.projectRoot;

    // Validate .git exists
    if (!existsSync(join(cwd, ".git"))) {
      return {
        title: "Not a git repository",
        output: `No .git directory found in ${cwd}. Initialize with 'git init' first.`,
        metadata: { error: true },
      };
    }

    // `commit` takes its args as the message, and `status` ignores them.
    if (params.args && params.subcommand !== "commit" && params.subcommand !== "status") {
      const problem = escapeProblem(params.subcommand, params.args, cwd);
      if (problem) {
        return {
          title: "Access denied",
          output: `⛔ Access denied: git ${params.subcommand}: ${problem}`,
          metadata: { error: true, blocked: true, subcommand: params.subcommand },
        };
      }
    }

    // Build the git command arguments
    let gitArgs: string[];
    let timeout = TIMEOUT;

    switch (params.subcommand) {
      case "status":
        gitArgs = ["status", "--short", "--branch"];
        break;

      case "diff":
        gitArgs = ["diff"];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        else gitArgs.push("--stat");
        break;

      case "log":
        gitArgs = [
          "log",
          "--oneline",
          "--graph",
          "--decorate",
          "-20",
        ];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        break;

      case "commit":
        if (!params.message && !params.args) {
          return {
            title: "git commit: missing message",
            output: "Commit requires a message. Use the 'message' parameter.",
            metadata: { error: true },
          };
        }
        gitArgs = ["commit", "-m", params.message || params.args || ""];
        break;

      case "branch":
        gitArgs = ["branch"];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        else gitArgs.push("-a", "--sort=-committerdate");
        break;

      case "add":
        if (!params.args) {
          return {
            title: "git add: missing files",
            output: "Specify files to add. Use args='.' to add all, or specific paths.",
            metadata: { error: true },
          };
        }
        gitArgs = ["add", ...params.args.split(/\s+/)];
        break;

      case "checkout":
        if (!params.args) {
          return {
            title: "git checkout: missing target",
            output: "Specify a branch name or file path.",
            metadata: { error: true },
          };
        }
        gitArgs = ["checkout", ...params.args.split(/\s+/)];
        break;

      case "stash":
        gitArgs = ["stash"];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        break;

      case "show":
        gitArgs = ["show", "--stat"];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        break;

      case "push":
        gitArgs = ["push"];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        timeout = PUSH_PULL_TIMEOUT;
        break;

      case "pull":
        gitArgs = ["pull"];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        timeout = PUSH_PULL_TIMEOUT;
        break;

      case "merge":
        if (!params.args) {
          return {
            title: "git merge: missing branch",
            output: "Specify a branch to merge. Example: args='feature-branch'",
            metadata: { error: true },
          };
        }
        gitArgs = ["merge", ...params.args.split(/\s+/)];
        if (params.message) gitArgs.push("-m", params.message);
        break;

      case "reset":
        gitArgs = ["reset"];
        if (params.args) gitArgs.push(...params.args.split(/\s+/));
        break;

      case "remote":
        gitArgs = ["remote", "-v"];
        if (params.args) gitArgs = ["remote", ...params.args.split(/\s+/)];
        break;

      case "tag":
        if (params.args) {
          gitArgs = ["tag", ...params.args.split(/\s+/)];
          if (params.message) gitArgs.push("-m", params.message);
        } else {
          gitArgs = ["tag", "-l", "--sort=-creatordate"];
        }
        break;

      case "cherry-pick":
        if (!params.args) {
          return {
            title: "git cherry-pick: missing commit",
            output: "Specify a commit hash to cherry-pick.",
            metadata: { error: true },
          };
        }
        gitArgs = ["cherry-pick", ...params.args.split(/\s+/)];
        break;

      default:
        return {
          title: "git: unknown subcommand",
          output: `Unknown subcommand: ${params.subcommand}`,
          metadata: { error: true },
        };
    }

    const result = await runGit(gitArgs, cwd, timeout, isLocalOnly(undefined, ctx.privacyRoot ?? cwd));
    const output = (result.stdout + result.stderr).trim();

    return {
      title: `git ${params.subcommand}${result.code !== 0 ? " (failed)" : ""}`,
      output: output || "(no output)",
      metadata: {
        subcommand: params.subcommand,
        exitCode: result.code,
        error: result.code !== 0,
      },
    };
  },
});
