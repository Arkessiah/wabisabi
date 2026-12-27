/**
 * Glob Tool
 *
 * Find files matching a glob pattern using Bun's native Glob API.
 * Security: Uses Bun.Glob (implemented in Zig) to prevent ReDoS vulnerabilities.
 */

import { statSync } from "fs";
import { resolve, isAbsolute } from "path";
import { Glob } from "bun";
import { z } from "zod";
import { defineTool, validatePathWithinProject } from "./index.js";

const MAX_RESULTS = 100;

/**
 * Whether a pattern can leave the project: a leading path that points outside,
 * or a ".." after the first wildcard. Checked before scanning, because walking
 * the parent folders is slow even if nothing gets listed.
 */
function patternEscapes(rawPattern: string, searchPath: string, projectRoot: string): boolean {
  // On Windows a backslash separates folders; elsewhere it escapes a character.
  const pattern = process.platform === "win32" ? rawPattern.replace(/\\/g, "/") : rawPattern;
  const wildcard = pattern.search(/[*?[\]{}!\\]/);
  const literal = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
  const base = literal.slice(0, literal.lastIndexOf("/") + 1);
  if (!validatePathWithinProject(resolve(searchPath, base), projectRoot).valid) return true;
  return pattern.slice(base.length).split(/[/{},]/).includes("..");
}

interface FileEntry {
  path: string;
  mtime: number;
}

export const globTool = defineTool("glob", {
  description:
    "Find files matching a glob pattern. Results are sorted by modification time (newest first).",
  parameters: z.object({
    pattern: z
      .string()
      .describe("Glob pattern to match files (e.g., '**/*.ts', 'src/**/*.js')"),
    path: z
      .string()
      .optional()
      .describe("Directory to search in (default: project root)"),
  }),
  async execute(args, ctx) {
    const searchPath = args.path
      ? isAbsolute(args.path)
        ? args.path
        : resolve(ctx.projectRoot, args.path)
      : ctx.projectRoot;

    // Security: Validate path is within project root
    const validation = validatePathWithinProject(searchPath, ctx.projectRoot);
    if (!validation.valid) {
      return {
        title: "Access denied",
        output: `⛔ ${validation.error}`,
        metadata: { error: true, blocked: true, path: searchPath },
      };
    }

    if (patternEscapes(args.pattern, searchPath, ctx.projectRoot)) {
      return {
        title: "Access denied",
        output: `⛔ Access denied: pattern "${args.pattern}" points outside project root (${ctx.projectRoot})`,
        metadata: { error: true, blocked: true, pattern: args.pattern },
      };
    }

    // Security: Use Bun.Glob (implemented in Zig) to prevent ReDoS vulnerabilities
    // Manual regex conversion is vulnerable to catastrophic backtracking
    const glob = new Glob(args.pattern);
    const results: FileEntry[] = [];

    try {
      // Scan directory with pattern
      for await (const file of glob.scan({ cwd: searchPath })) {
        if (results.length >= MAX_RESULTS) break;

        const fullPath = resolve(searchPath, file);
        if (!validatePathWithinProject(fullPath, ctx.projectRoot).valid) continue;

        try {
          const stat = statSync(fullPath);
          results.push({ path: fullPath, mtime: stat.mtimeMs });
        } catch {
          // File might have been deleted during scan
          results.push({ path: fullPath, mtime: 0 });
        }
      }
    } catch (error) {
      return {
        title: "Glob error",
        output: `Cannot execute glob pattern "${args.pattern}": ${error instanceof Error ? error.message : "unknown error"}`,
        metadata: { error: true, pattern: args.pattern },
      };
    }

    // Sort by mtime descending (newest first)
    results.sort((a, b) => b.mtime - a.mtime);

    if (results.length === 0) {
      return {
        title: "No files found",
        output: `No files matching "${args.pattern}" in ${searchPath}`,
        metadata: { count: 0, truncated: false },
      };
    }

    const truncated = results.length >= MAX_RESULTS;
    const output = results.map((f) => f.path).join("\n");

    return {
      title: `glob: ${args.pattern}`,
      output:
        output +
        (truncated ? `\n\n(Results truncated at ${MAX_RESULTS} files)` : ""),
      metadata: { count: results.length, truncated },
    };
  },
});
