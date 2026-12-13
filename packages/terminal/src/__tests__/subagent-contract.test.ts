/** The subagent contract from @wabisabi/core, as the CLI and the extension share it. */
import { describe, it, expect } from "bun:test";
import { parseTaskArgs, runToolCallsInOrder } from "@wabisabi/core";

const call = (name: string, id = "") => ({ id, function: { name } });

describe("runToolCallsInOrder", () => {
  it("runs every call once and keeps the order, even when ids are empty or repeated", async () => {
    const ran: string[] = [];
    const calls = [call("task"), call("read"), call("task"), call("read", "x"), call("list", "x")];
    const out = await runToolCallsInOrder(calls, async (c) => {
      ran.push(c.function.name);
      return c.function.name;
    });
    expect(out.map((o) => o.result)).toEqual(["task", "read", "task", "read", "list"]);
    expect(ran.sort()).toEqual(["list", "read", "read", "task", "task"]);
  });

  it("starts the task calls before the others", async () => {
    const order: string[] = [];
    await runToolCallsInOrder([call("read"), call("task"), call("task")], async (c) => {
      order.push(c.function.name);
    });
    expect(order).toEqual(["task", "task", "read"]);
  });
});

describe("parseTaskArgs", () => {
  it("takes a read-only role and an objective of 1 to 4000 characters", () => {
    expect(parseTaskArgs({ role: "review", objective: "x" })).toEqual({ ok: true, value: { role: "review", objective: "x" } });
    expect(parseTaskArgs({ role: "write", objective: "x" }).ok).toBe(false);
    expect(parseTaskArgs({ role: "search", objective: "" }).ok).toBe(false);
    expect(parseTaskArgs({ role: "search", objective: "a".repeat(4001) }).ok).toBe(false);
    expect(parseTaskArgs(null).ok).toBe(false);
  });
});
