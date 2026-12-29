/**
 * Session Goal — Schemas & Types
 *
 * A goal keeps a session working toward an objective instead of answering one
 * turn. The loop that drives it lives in the daemon, so it survives the terminal.
 *
 * Design note: the working agent has **no channel to declare itself done**.
 * Termination is decided by an independent auditor (the small model) or by a
 * hard stop (budget, turn cap). An agent that grades its own work always passes.
 */

import { z } from "zod";
import { ModelRouteSchema } from "../services/model-route.js";

/** Hard cap on auto-continuations, whatever the auditor says. */
export const MAX_AUTO_TURNS = 20;
/** Consecutive `blocked` verdicts before the goal actually settles. */
export const BLOCKED_STREAK_LIMIT = 3;
/** Consecutive failed/unavailable audits tolerated before settling as blocked. */
export const AUDIT_FAIL_LIMIT = 2;
/** Objective text is clamped to this before being stored. */
export const MAX_OBJECTIVE_CHARS = 5_000;

export const GoalStatusSchema = z.enum([
  "active",
  "paused",
  "blocked",
  "budgetLimited",
  "complete",
]);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;

export const GoalVerdictSchema = z.enum(["continue", "complete", "blocked"]);
export type GoalVerdict = z.infer<typeof GoalVerdictSchema>;

export const SessionGoalSchema = z.object({
  /** Opaque per-goal id; guards against stale writes from an older loop. */
  id: z.string(),
  sessionId: z.string(),
  objective: z.string().max(MAX_OBJECTIVE_CHARS),
  status: GoalStatusSchema.default("active"),

  /** Optional ceiling on tokens the goal may spend. */
  tokenBudget: z.number().int().positive().optional(),
  /** tokensCommitted + current segment. Monotonic. */
  tokensUsed: z.number().int().min(0).default(0),
  /** Snapshot of the newest pre-goal turn; the segment's zero. */
  tokensBaseline: z.number().int().min(0).default(0),
  /** Closed segments' total. One segment per compaction. */
  tokensCommitted: z.number().int().min(0).default(0),

  /** Auto-continuations sent so far. */
  turnsUsed: z.number().int().min(0).default(0),
  /** Consecutive `blocked` verdicts. */
  blockedStreak: z.number().int().min(0).default(0),
  /** Consecutive failed or unavailable audits. */
  auditFailStreak: z.number().int().min(0).default(0),

  /**
   * What the user picked in the session that owns the goal, which the daemon cannot
   * see. Only the user's actions write these two; the loop keeps what is on disk.
   * The config is not copied here: it is read before every request.
   */
  privacy: z.literal("local").optional(),
  route: ModelRouteSchema.optional(),

  /** Latest auditor note, for the user. */
  note: z.string().max(280).optional(),
  /** Why it settled, or 'resumed' as a kickoff signal. */
  statusReason: z.string().optional(),

  createdAt: z.number(),
  updatedAt: z.number(),
});

export type SessionGoal = z.infer<typeof SessionGoalSchema>;

export const GoalConfigSchema = z.object({
  /**
   * Which model decides whether a goal is finished. `session` asks the one that
   * did the work, in a separate call that sees none of its history. `small` asks
   * the local helper: free, but the default one (`qwen2.5:0.5b`) never closed a
   * finished goal when measured, so it needs a bigger `cortex.model`.
   */
  auditModel: z.enum(["session", "small"]).default("session"),
  /**
   * Which model distills a completed goal into a skill proposal.
   * `session` uses the model that did the work — if the user pays for good
   * infrastructure, that is the one worth writing with. `small` uses the local
   * helper: nearly free, noticeably worse prose. Either way the draft records
   * which one wrote it.
   */
  harvestModel: z.enum(["session", "small"]).default("session"),
  /** Harvest a skill proposal when a goal completes. */
  harvestSkills: z.boolean().default(true),
  /**
   * What an UNATTENDED turn may do.
   *
   * `read-only` (default): `write`, `edit` and `bash` are withheld. Enabling
   * `allowBash` was consent given **with a confirmation prompt in front of you**,
   * one call at a time; it is not consent for a loop to run shell commands while
   * you sleep. `inherit` is that second, separate decision: it adds `write` and
   * `edit` (if `allowFileWrite` is on) inside the goal's own worktree. `bash` is
   * never available unattended: a worktree does not confine a shell.
   */
  autonomousTools: z.enum(["read-only", "inherit"]).default("read-only"),
  /** Tool-call iterations allowed inside a single unattended turn. */
  maxTurnIterations: z.number().int().min(1).max(50).default(10),
});

export type GoalConfig = z.infer<typeof GoalConfigSchema>;

/** What the auditor returns. */
export interface AuditResult {
  verdict: GoalVerdict;
  note: string;
}

/** What one tick decided, so the caller can act and the user can be told. */
export type GoalDecision =
  /** Send another continuation. */
  | { action: "continue"; reason: "audited" | "post-compaction" | "resumed-after-abort"; goal: SessionGoal }
  /** Goal reached a terminal state. */
  | { action: "settle"; status: Exclude<GoalStatus, "active">; reason: string; goal: SessionGoal }
  /** Nothing to do right now; the next idle re-arms the loop. */
  | { action: "wait"; reason: string; goal: SessionGoal };
