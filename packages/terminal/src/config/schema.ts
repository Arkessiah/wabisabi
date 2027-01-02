/**
 * WabiSabi Configuration Schemas
 *
 * Zod schemas for global and project-level configuration.
 * Supports both legacy (flat strings) and new (providers object) formats.
 */

import { usableSubstratumUrl } from "@wabisabi/core";
import { z } from "zod";
import { CortexConfigSchema } from "../cortex/schema.js";
import { DaemonConfigSchema } from "../daemon/schema.js";
import { GoalConfigSchema } from "../goal/schema.js";

// ── Tool Permissions ───────────────────────────────────────────

/**
 * Every registered tool MUST map to a key here.
 * `checkPermission` returns true for any tool it does not know, so an unmapped
 * tool runs with no gate at all — the failure is silent, which is why the
 * mapping is asserted by a test instead of trusted.
 *
 * Defaults preserve today's behaviour: these tools already ran unrestricted, and
 * flipping them off by surprise would break working setups. What the new keys
 * buy is the ability to turn them off, plus the audit trail of them existing.
 */
/**
 * Default sampling temperature (Antonio, 2026-12-13: 0.7, changeable).
 * The VS Code extension uses the same value (packages/vscode/src/config.ts).
 */
export const DEFAULT_TEMPERATURE = 0.7;

/**
 * What changing the temperature does, for the person choosing it. Kept in
 * step with the `wabisabi.temperature` setting in packages/vscode/package.json.
 */
export const TEMPERATURE_GUIDE = [
  { range: "0 – 0.3", name: "precise", text: "Nearly the same answer every time. Best for editing code and calling tools: fewer malformed tool calls and invented names. Can repeat itself or get stuck on one approach." },
  { range: "0.4 – 0.8", name: "balanced (0.7 is the default)", text: "Good for explaining, planning and everyday chat. Now and then a tool call or an edit comes out wrong and has to be retried." },
  { range: "0.9 – 2", name: "creative", text: "More varied ideas and wording, useful for brainstorming or naming. Not recommended for the BUILD agent: more mistakes in code, broken tool calls and made-up facts. Above 1.2 answers often stop making sense." },
] as const;

export const ToolPermissionsSchema = z.object({
  allowFileRead: z.boolean().default(true),
  allowFileWrite: z.boolean().default(false),
  allowBash: z.boolean().default(false),
  allowGrep: z.boolean().default(true),
  allowGlob: z.boolean().default(true),
  allowList: z.boolean().default(true),
  /** `git`. Read subcommands are harmless; commit/push/reset are not. */
  allowGit: z.boolean().default(true),
  /** `web`. Outbound network: a model can encode data into a URL. */
  allowWeb: z.boolean().default(true),
  /** `update_plan` / `update_todo`, which write PLAN.md and TODO.md. */
  allowPlanWrite: z.boolean().default(true),
  /**
   * `task`: read-only subagents (ARK-483). On by default because they only
   * read, but each one is a model call that is charged.
   */
  allowDelegate: z.boolean().default(true),
});

// ── Provider Schemas ───────────────────────────────────────────

export const OllamaNodeSchema = z.object({
  name: z.string(),
  url: z.string(),
  gpu: z.enum(["nvidia", "amd", "metal", "cpu"]).optional(),
  priority: z.number().min(1).max(10).default(5),
});

export const OllamaProviderSchema = z.object({
  mode: z.enum(["local", "cluster"]).default("local"),
  nodes: z.array(OllamaNodeSchema).default([
    { name: "local", url: "http://localhost:11434", priority: 5 },
  ]),
});

export const SubstratumProviderSchema = z.object({
  enabled: z.boolean().default(false),
  /** Empty until the user sets one: there is no default server. */
  url: z.string().default("").transform(usableSubstratumUrl),
  apiKey: z.string().optional(),
});

export const ProvidersSchema = z.object({
  substratum: SubstratumProviderSchema.prefault({}),
  ollama: OllamaProviderSchema.prefault({}),
});

// ── Global Config ──────────────────────────────────────────────

export const GlobalConfigSchema = z.object({
  model: z.string().default("llama3.2"),
  locale: z.enum(["en", "es", "auto"]).default("auto"),
  providerStrategy: z
    .enum([
      "local",           // Ollama only (single instance)
      "cluster",         // Ollama cluster only
      "cloud",           // Substratum only
      "cluster-cloud",   // Cluster + Substratum
      "hybrid-local-first",   // Local Ollama + Substratum (local preferred)
      "hybrid-cloud-first",   // Substratum + Local Ollama (cloud preferred)
      "hybrid-full",          // Local + Cluster + Substratum (distribute load)
    ])
    .default("hybrid-local-first"),
  // Legacy fields (backward-compat, migrated to providers on load)
  substratum: z.string().optional(),
  ollama: z.string().optional(),
  apiKey: z.string().optional(),
  // New: structured providers config
  providers: ProvidersSchema.optional(),
  privacy: z
    .enum(["local", "hybrid", "semi", "full"])
    .default("hybrid"),
  tools: ToolPermissionsSchema.prefault({}),
  defaultAgent: z
    .enum(["build", "plan", "search"])
    .default("build"),
  temperature: z
    .number()
    .min(0)
    .max(2)
    .default(DEFAULT_TEMPERATURE)
    .describe("Sampling temperature, sent with every request. 0–0.3 precise (best for code and tools), 0.4–0.8 balanced, above 0.8 creative and error-prone. See TEMPERATURE_GUIDE."),
  maxTokens: z.number().default(4096),
  /**
   * Subagents (the `task` tool) one message of yours may start (ARK-483).
   * Each is charged as its own model calls; 0 turns them off.
   */
  maxSubagentsPerMessage: z.number().int().min(0).max(16).default(4),
  streaming: z.boolean().default(true),
  cortex: CortexConfigSchema.optional(),
  daemon: DaemonConfigSchema.optional(),
  goal: GoalConfigSchema.optional(),
  sessionsDir: z.string().optional(),
  profile: z
    .object({
      hat: z.string().nullable().default(null),
      profile: z.string().nullable().default(null),
      style: z.string().nullable().default(null),
    })
    .optional(),
});

// ── Project Config ─────────────────────────────────────────────

export const ProjectConfigSchema = GlobalConfigSchema.partial().extend({
  projectName: z.string().optional(),
  techStack: z.array(z.string()).optional(),
  ignorePaths: z.array(z.string()).optional(),
});

// ── Types ──────────────────────────────────────────────────────

export type ToolPermissions = z.infer<typeof ToolPermissionsSchema>;
export type OllamaNode = z.infer<typeof OllamaNodeSchema>;
export type OllamaProvider = z.infer<typeof OllamaProviderSchema>;
export type SubstratumProvider = z.infer<typeof SubstratumProviderSchema>;
export type ProvidersConfig = z.infer<typeof ProvidersSchema>;
export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
export type MergedConfig = GlobalConfig;
export type { CortexConfig } from "../cortex/schema.js";
export type { DaemonConfig } from "../daemon/schema.js";
export type { GoalConfig } from "../goal/schema.js";
