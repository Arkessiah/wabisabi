import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { StackDetector } from "../context/detector.js";
import { ProjectContext } from "../context/index.js";
import { configManager } from "../config/index.js";

const dir = mkdtempSync(join(tmpdir(), "wabi-nostack-"));
const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  for (const s of spies) s.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

test("without a detected stack it still creates TODO.md, and no half-written AGENTS.md or PLAN.md", async () => {
  spies.push(
    spyOn(StackDetector.prototype, "detect").mockImplementation(async () => {
      throw new Error("unreadable");
    }),
    // The shared config must not end up pointing at this folder.
    spyOn(configManager, "loadGlobal").mockReturnValue(configManager.getMerged()),
    spyOn(configManager, "loadProject").mockReturnValue(null),
  );
  writeFileSync(join(dir, "package.json"), "{}");
  const context = new ProjectContext();
  await context.initialize(dir);

  expect(context.getStack()).toBeNull();
  expect(existsSync(join(dir, "TODO.md"))).toBe(true);
  expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
  expect(existsSync(join(dir, "PLAN.md"))).toBe(false);
});
