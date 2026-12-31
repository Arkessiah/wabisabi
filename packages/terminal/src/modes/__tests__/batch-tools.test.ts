/** A batch task runs with nobody watching, so its `tools` list has to hold at execution time. */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ApiClient } from "../../clients/api-client.js";
import { projectContext } from "../../context/index.js";
import { toolRegistry } from "../../tools/index.js";
import { batchMode } from "../batch.js";

let dir: string;
let executed: string[];
let answers: string[];
let spies: Array<{ mockRestore(): void }>;

/** The model asks for these on its first turn, whatever it was offered. */
const ASKED = ["read", "write", "bash", "git"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wabi-batch-"));
  executed = [];
  answers = [];
  spies = [
    spyOn(projectContext, "initialize").mockImplementation(async () => {}),
    spyOn(projectContext, "getSystemPrompt").mockReturnValue(""),
    spyOn(projectContext, "getProjectRoot").mockReturnValue(dir),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(toolRegistry, "execute").mockImplementation(async (name) => {
      executed.push(name);
      return { title: "ok", output: "ok", metadata: {} };
    }),
    spyOn(ApiClient.prototype, "chatWithTools").mockImplementation((async (messages: Array<{ role: string; content: string }>) => {
      const results = messages.filter((m) => m.role === "tool").map((m) => m.content);
      if (results.length) {
        answers.push(...results);
        return { choices: [{ message: { content: "hecho" } }] };
      }
      const tool_calls = ASKED.map((name) => ({ id: name, type: "function", function: { name, arguments: '{"subcommand":"commit"}' } }));
      return { choices: [{ message: { content: null, tool_calls } }] };
    }) as never),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

async function runTasks(...tasks: Array<{ tools?: string[] }>) {
  const file = join(dir, "batch.json");
  writeFileSync(file, JSON.stringify({ version: "1", tasks: tasks.map((t, i) => ({ name: `t${i}`, prompt: "p", ...t })) }));
  return batchMode(file, { model: "m", provider: "ollama" } as never);
}

test("una tarea solo ejecuta las tools de su lista, y el modelo sabe por que", async () => {
  await runTasks({ tools: ["read"] });
  expect(executed).toEqual(["read"]);
  expect(answers).toHaveLength(ASKED.length);
  expect(answers[2]).toContain('"bash" no esta disponible');
});

test("una lista vacia no da ninguna", async () => {
  await runTasks({ tools: [] });
  expect(executed).toEqual([]);
});

test("cada tarea tiene la suya: la de una no pasa a la siguiente", async () => {
  await runTasks({ tools: ["bash"] }, { tools: ["read"] });
  expect(executed).toEqual(["bash", "read"]);
});

test("git, si la tarea lo pide, no queda limitado a consultas", async () => {
  await runTasks({ tools: ["read", "git"] });
  expect(executed).toEqual(["read", "git"]);
});

test("sin lista, las de siempre", async () => {
  await runTasks({});
  expect(executed).toEqual(["read", "write", "bash"]);
});

/** Answers each task in turn with one of these, instead of asking for tools. */
function reply(...responses: unknown[]) {
  spies.push(spyOn(console, "error").mockImplementation(() => {}));
  spyOn(ApiClient.prototype, "chatWithTools").mockImplementation((async () => responses.shift()) as never);
}
const good = { id: "1", choices: [{ message: { content: "hecho" } }] };
const down = { id: "error", choices: [{ message: { content: "Error: Ollama no responde" } }] };

test("si el modelo falla, la tarea cuenta como fallida y las demas siguen", async () => {
  reply(down, good);
  expect(await runTasks({}, {})).toBe(1);
  expect(console.error).toHaveBeenCalledWith("  FAILED: Ollama no responde\n");
  const log = (console.log as unknown as { mock: { calls: string[][] } }).mock.calls.flat().join("\n");
  expect(log).toContain("[2/2] t1");
  expect(log).toContain("1 passed, 1 failed");
});

test("una respuesta sin mensaje es un fallo, no un exito vacio", async () => {
  reply({ id: "1", choices: [] });
  expect(await runTasks({})).toBe(1);
});

test("si todas acaban bien, no hay fallos", async () => {
  reply(good);
  expect(await runTasks({})).toBe(0);
});
