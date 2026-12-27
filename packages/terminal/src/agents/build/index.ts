import type { CLIOptions } from "../../clients/api-client.js";
import type { TerminalIO } from "../../tui/types.js";
import { BaseAgent } from "../base-agent.js";
import { BUILD_AGENT } from "./definition.js";

export class BuildAgent extends BaseAgent {
  constructor(opts: CLIOptions, io?: TerminalIO) {
    super(BUILD_AGENT, opts, io);
  }
}
