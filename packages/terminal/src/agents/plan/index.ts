import type { CLIOptions } from "../../clients/api-client.js";
import type { TerminalIO } from "../../tui/types.js";
import { BaseAgent } from "../base-agent.js";
import { PLAN_AGENT } from "./definition.js";

export class PlanAgent extends BaseAgent {
  constructor(opts: CLIOptions, io?: TerminalIO) {
    super(PLAN_AGENT, opts, io);
  }
}
