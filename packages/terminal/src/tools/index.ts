/**
 * WabiSabi Tool Engine
 *
 * Framework for defining, registering, and executing tools.
 * Tools are the core capabilities that agents use to interact with the filesystem,
 * execute commands, and search code.
 */

import { z } from "zod";
import { configManager } from "../config/index.js";
import { ToolPermissionsSchema } from "../config/schema.js";
import type { ToolPermissions } from "../config/schema.js";
import { localToolProblem, PrivacyBlockedError } from "../services/privacy-gate.js";

// ── Types ──────────────────────────────────────────────────────

export interface ToolResult {
  title: string;
  output: string;
  metadata: Record<string, unknown>;
}

export interface ToolContext {
  projectRoot: string;
  sessionId?: string;
  abort?: AbortSignal;
  /** The user said yes to this very call. Under "local", `bash` does not run without it. */
  confirmed?: boolean;
  /** Project whose privacy applies, when the tools run in a copy of it (a goal's worktree). */
  privacyRoot?: string;
  /**
   * Runs a read-only subagent (the `task` tool, ARK-483). Only the chat agent
   * passes it: where it is absent (collab, goal, a subagent itself) `task`
   * says delegation is not available, so nothing delegates twice.
   */
  delegate?: (req: { role: "search" | "summarize" | "review"; objective: string }) => Promise<{
    ok: boolean;
    text: string;
    line: string;
    model: string | null;
    tokens: number;
  }>;
}

export interface ToolDefinition<P extends z.ZodType = z.ZodType> {
  id: string;
  description: string;
  parameters: P;
  execute(args: z.infer<P>, ctx: ToolContext): Promise<ToolResult>;
}

// ── Constants ──────────────────────────────────────────────────

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024; // 50KB
const MAX_LINE_LENGTH = 2000;

// ── Security: Path Traversal Prevention ───────────────────────

import { normalize, relative, isAbsolute as isAbsolutePath } from "path";
import { realTarget } from "./path-check.js";

/** By segment, not by prefix: "..name" is a valid name inside the project. */
function leavesRoot(rel: string): boolean {
  return rel.split(/[\\/]/)[0] === ".." || isAbsolutePath(rel);
}

/**
 * Validates that a resolved path is within the project root.
 * Prevents path traversal attacks using ../../../etc/passwd patterns.
 *
 * @param resolvedPath - The absolute path to validate
 * @param projectRoot - The project root directory
 * @returns Validation result with error message if invalid
 */
export function validatePathWithinProject(
  resolvedPath: string,
  projectRoot: string
): { valid: boolean; error?: string; normalized?: string } {
  try {
    // Normalize both paths to handle . and .. correctly
    const normalizedRoot = normalize(projectRoot);
    const normalizedPath = normalize(resolvedPath);

    // Get relative path from project root to resolved path
    const rel = relative(normalizedRoot, normalizedPath);

    // If rel starts with .. or is absolute, it's outside project root
    if (leavesRoot(rel)) {
      return {
        valid: false,
        error: `Access denied: path is outside project root (${projectRoot})`,
      };
    }

    // Again after following symlinks: a cloned repository can bring one that points anywhere.
    const realRel = relative(realTarget(normalizedRoot), realTarget(normalizedPath));
    if (leavesRoot(realRel)) {
      return {
        valid: false,
        error: `Access denied: path is a symlink that leads outside project root (${projectRoot})`,
      };
    }

    return { valid: true, normalized: normalizedPath };
  } catch (error) {
    return { valid: false, error: `Path validation failed: ${error}` };
  }
}

// ── Permission Mapping ─────────────────────────────────────────

const TOOL_PERMISSION_MAP: Record<string, keyof ToolPermissions> = {
  read: "allowFileRead",
  write: "allowFileWrite",
  edit: "allowFileWrite",
  bash: "allowBash",
  grep: "allowGrep",
  glob: "allowGlob",
  list: "allowList",
  skill: "allowFileRead",
  git: "allowGit",
  web: "allowWeb",
  update_plan: "allowPlanWrite",
  update_todo: "allowPlanWrite",
  task: "allowDelegate",
};

/** Registered tool ids, for the test that asserts none escapes the map. */
export { TOOL_PERMISSION_MAP };

/** Schema defaults, resolved once, for keys an older config never wrote. */
const PERMISSION_DEFAULTS = ToolPermissionsSchema.parse({});

export function checkPermission(toolId: string): boolean {
  const config = configManager.getMerged();
  const key = TOOL_PERMISSION_MAP[toolId];
  // An unmapped tool runs ungated. That is the behaviour, not an accident, but
  // it is a silent one — `permissions.test.ts` asserts every registered tool is
  // mapped so a new tool cannot slip through unnoticed.
  if (!key) return true;

  const value = config.tools?.[key];
  // A key the stored config predates is UNKNOWN, not denied. Adding a permission
  // must never silently switch off a tool that already worked for someone whose
  // `config.jsonc` was written before the key existed.
  return typeof value === "boolean" ? value : PERMISSION_DEFAULTS[key];
}

// ── Truncation ─────────────────────────────────────────────────

export function truncateOutput(text: string): { content: string; truncated: boolean } {
  const lines = text.split("\n");
  let byteCount = 0;
  let lineCount = 0;
  const result: string[] = [];

  for (const line of lines) {
    const truncatedLine =
      line.length > MAX_LINE_LENGTH
        ? line.slice(0, MAX_LINE_LENGTH) + "..."
        : line;
    const lineBytes = Buffer.byteLength(truncatedLine, "utf-8");

    if (byteCount + lineBytes > MAX_BYTES || lineCount >= MAX_LINES) {
      const remaining = lines.length - lineCount;
      result.push(
        `\n... ${remaining} lines truncated (output exceeded ${MAX_LINES} lines / ${MAX_BYTES / 1024}KB) ...`,
      );
      return { content: result.join("\n"), truncated: true };
    }

    result.push(truncatedLine);
    byteCount += lineBytes + 1; // +1 for newline
    lineCount++;
  }

  return { content: result.join("\n"), truncated: false };
}

// ── Line Numbering ─────────────────────────────────────────────

export function addLineNumbers(text: string, startLine: number = 1): string {
  const lines = text.split("\n");
  const totalLines = startLine + lines.length - 1;
  const padWidth = Math.max(5, String(totalLines).length);

  return lines
    .map((line, i) => {
      const lineNum = String(startLine + i).padStart(padWidth, "0");
      return `${lineNum}| ${line}`;
    })
    .join("\n");
}

// ── Tool Factory ───────────────────────────────────────────────

export function defineTool<P extends z.ZodType>(
  id: string,
  def: Omit<ToolDefinition<P>, "id">,
): ToolDefinition<P> {
  return {
    id,
    description: def.description,
    parameters: def.parameters,
    execute: async (args: z.infer<P>, ctx: ToolContext): Promise<ToolResult> => {
      // Validate parameters
      const parsed = def.parameters.parse(args);

      // Check permissions
      if (!checkPermission(id)) {
        return {
          title: `Permission denied: ${id}`,
          output: `Tool "${id}" is not allowed by current permissions. Use --allow-file-read, --allow-file-write, or --allow-system-commands flags.`,
          metadata: { error: true, permission: TOOL_PERMISSION_MAP[id] },
        };
      }

      // Check privacy
      const blocked = localToolProblem(id, parsed, ctx);
      if (blocked) {
        return {
          title: `Blocked by privacy: ${id}`,
          output: new PrivacyBlockedError(blocked).message,
          metadata: { error: true, blocked: true, privacy: "local" },
        };
      }

      // Check abort
      if (ctx.abort?.aborted) {
        return {
          title: `Aborted: ${id}`,
          output: "Operation was cancelled.",
          metadata: { aborted: true },
        };
      }

      // Execute
      const result = await def.execute(parsed, ctx);

      // Truncate output if needed
      const { content, truncated } = truncateOutput(result.output);
      return {
        ...result,
        output: content,
        metadata: { ...result.metadata, truncated },
      };
    },
  };
}

// ── Tool Registry ──────────────────────────────────────────────

export class ToolRegistry {
  private tools: Map<string, ToolDefinition> = new Map();

  register(tool: ToolDefinition): void {
    this.tools.set(tool.id, tool);
  }

  get(id: string): ToolDefinition | undefined {
    return this.tools.get(id);
  }

  list(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  has(id: string): boolean {
    return this.tools.has(id);
  }

  async execute(
    id: string,
    args: unknown,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(id);
    if (!tool) {
      return {
        title: `Unknown tool: ${id}`,
        output: `Tool "${id}" not found. Available tools: ${Array.from(this.tools.keys()).join(", ")}`,
        metadata: { error: true },
      };
    }
    try {
      return await tool.execute(args, ctx);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      return {
        title: `Error: ${id}`,
        output: `Tool "${id}" failed: ${message}`,
        metadata: { error: true, errorMessage: message },
      };
    }
  }

  toToolSpecs(toolIds?: string[]): ToolSpec[] {
    const tools = toolIds
      ? toolIds.map((id) => this.tools.get(id)).filter(Boolean)
      : Array.from(this.tools.values());

    return (tools as ToolDefinition[]).map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.id,
        description: tool.description,
        parameters: zodToJsonSchema(tool.parameters),
      },
    }));
  }
}

export const toolRegistry = new ToolRegistry();

// ── OpenAI Tool Spec Format ────────────────────────────────────

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: object;
  };
}

function zodToJsonSchema(schema: z.ZodType): object {
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape;
    const properties: Record<string, object> = {};
    const required: string[] = [];

    for (const [key, value] of Object.entries(shape)) {
      const zodField = value as z.ZodType;
      properties[key] = zodFieldToJson(zodField);
      if (!(zodField instanceof z.ZodOptional)) {
        required.push(key);
      }
    }

    return { type: "object", properties, required };
  }
  return { type: "object" };
}

function zodFieldToJson(field: z.ZodType): object {
  if (field instanceof z.ZodString) {
    return { type: "string", description: field.description || "" };
  }
  if (field instanceof z.ZodNumber) {
    return { type: "number", description: field.description || "" };
  }
  if (field instanceof z.ZodBoolean) {
    return { type: "boolean", description: field.description || "" };
  }
  if (field instanceof z.ZodOptional) {
    return zodFieldToJson(field.unwrap() as z.ZodType);
  }
  if (field instanceof z.ZodDefault) {
    return zodFieldToJson(field.unwrap() as z.ZodType);
  }
  if (field instanceof z.ZodArray) {
    return { type: "array", items: zodFieldToJson(field.element as z.ZodType) };
  }
  return { type: "string" };
}
