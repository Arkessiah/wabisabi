import type { CLIOptions } from "../../clients/api-client.js";
import type { TerminalIO } from "../../tui/types.js";
import { BaseAgent } from "../base-agent.js";
import { SEARCH_AGENT } from "./definition.js";

export class SearchAgent extends BaseAgent {
  constructor(opts: CLIOptions, io?: TerminalIO) {
    super(SEARCH_AGENT, opts, io);
  }
}
