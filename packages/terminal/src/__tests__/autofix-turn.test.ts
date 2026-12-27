/** What `/autofix` sends back to the model after running the tools it asked for. */
import { afterEach, expect, test } from "bun:test";
import { SearchAgent } from "../agents/search/index.js";
import type { TerminalIO } from "../tui/types.js";

const io = new Proxy({} as TerminalIO, { get: () => () => {} });
const agent = new SearchAgent({ model: "m", provider: "ollama" } as never, io) as any;
afterEach(() => agent.client.destroy());

test("tool results go back as text, right after the message that asked for them", async () => {
  const call = { id: "c1", type: "function", function: { name: "read", arguments: "{}" } };
  const replies = [
    { content: "", tool_calls: [call], finish_reason: "tool_calls" },
    { content: "fixed it", tool_calls: [], finish_reason: "stop" },
  ];
  agent.streamResponse = async () => replies.shift();
  agent.executeToolCall = async () => ({ args: {}, output: "file contents", title: "read" });

  expect(await agent.runAutofixTurn("boom", 1, 5)).toBe("fixed it");

  const [user, ...rest] = agent.conversationHistory;
  expect(user.content).toContain("boom");
  expect(rest).toEqual([
    { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", content: "file contents", tool_call_id: "c1" },
    { role: "assistant", content: "fixed it" },
  ]);
});
