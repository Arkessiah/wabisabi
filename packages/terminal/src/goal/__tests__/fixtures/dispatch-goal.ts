/** Runs one unattended turn per session id, the way the daemon does. Used by goal-e2e.test.ts. */
import { createAgentBridge } from "../../bridge.js";
import { GoalStore } from "../../store.js";
import { toolRegistry } from "../../../tools/index.js";
import { bashTool } from "../../../tools/bash.js";
import { editTool } from "../../../tools/edit.js";
import { readTool } from "../../../tools/read.js";
import { writeTool } from "../../../tools/write.js";

for (const tool of [readTool, writeTool, editTool, bashTool]) toolRegistry.register(tool);

const bridge = createAgentBridge({ autonomousTools: "inherit", harvestSkills: false, log: (m) => console.log(m) });
for (const sessionId of process.argv.slice(2)) {
  const goal = new GoalStore().get(sessionId);
  if (!goal) throw new Error(`no goal for ${sessionId}`);
  await bridge.dispatch(goal);
}
process.exit(0);
