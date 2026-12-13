/**
 * `task`: hand a read-only piece of work to a subagent and get its answer back
 * (D7, ARK-483). The subagent itself runs in agents/subagent.ts; this tool only
 * checks the request and reports.
 */
import { z } from "zod";
import { defineTool } from "./index.js";
import { SUBAGENT_ROLES } from "../agents/subagent.js";

export const taskTool = defineTool("task", {
  description:
    "Delegate a self-contained, read-only piece of work to a subagent, which runs on a cheaper model " +
    "chosen for its role and returns a summary. Use it for work that would fill your context: searching " +
    "the codebase (role search), digesting long files (summarize) or checking code for problems (review). " +
    "Give it everything it needs in `objective`: it does not see this conversation. Several task calls in " +
    "one turn run in parallel. Subagents cannot write files or run commands.",
  parameters: z.object({
    role: z.enum(SUBAGENT_ROLES).describe("search | summarize | review"),
    objective: z
      .string()
      .min(1)
      .max(4000)
      .describe("What to do and what to hand back, with the paths or names involved."),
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
