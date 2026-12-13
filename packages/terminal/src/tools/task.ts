/**
 * `task`: hand a read-only piece of work to a subagent and get its answer back
 * (D7, ARK-483). The subagent itself runs in agents/subagent.ts; this tool only
 * checks the request and reports.
 */
import { z } from "zod";
import { defineTool } from "./index.js";
import { SUBAGENT_ROLES } from "../agents/subagent.js";
import { TASK_OBJECTIVE_HINT, TASK_OBJECTIVE_MAX, TASK_ROLE_HINT, TASK_TOOL_DESCRIPTION, TASK_TOOL_ID } from "@wabisabi/core";

export const taskTool = defineTool(TASK_TOOL_ID, {
  description: TASK_TOOL_DESCRIPTION,
  parameters: z.object({
    role: z.enum(SUBAGENT_ROLES).describe(TASK_ROLE_HINT),
    objective: z
      .string()
      .min(1)
      .max(TASK_OBJECTIVE_MAX)
      .describe(TASK_OBJECTIVE_HINT),
  }),
  async execute(args, ctx) {
    if (!ctx.delegate) {
      return {
        title: "task: not available",
        output: "Delegating to a subagent is not available here. Do the work yourself with your own tools.",
        metadata: { error: true },
      };
    }
    const r = await ctx.delegate(args);
    return {
      title: `task ${r.line}`,
      output: r.ok ? r.text : `The ${args.role} subagent failed: ${r.text}`,
      metadata: { role: args.role, model: r.model, tokens: r.tokens, ...(r.ok ? {} : { error: true }) },
    };
  },
});
