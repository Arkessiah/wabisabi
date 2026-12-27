/** What makes an agent BUILD, PLAN or SEARCH. Apart from the classes so a session can change it. */

import type { AgentType } from "../services/agent-switcher.js";

export interface AgentDefinition {
  type: AgentType;
  header: string;
  systemPrompt: string;
  toolIds: string[];
}
