/** The search path was confined, but the pattern could climb out of it. */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { globTool } from "../glob.js";
import type { ToolContext } from "../index.js";

let base: string;
let ctx: ToolContext;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "wabi-glob-")));
  for (const name of ["proyecto/src", "proyecto/lib", "proyecto-vecino"]) mkdirSync(join(base, name), { recursive: true });
  writeFileSync(join(base, "proyecto-vecino", "secreto.txt"), "x");
  writeFileSync(join(base, "proyecto", "src", "a.ts"), "x");
  writeFileSync(join(base, "proyecto", "lib", "b.ts"), "x");
  ctx = { projectRoot: join(base, "proyecto"), sessionId: "s" } as ToolContext;
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("deniega patrones que salen del proyecto", async () => {
  const outside = [
    "../proyecto-vecino/*",
    "../**/*.txt",
    "src/../../proyecto-vecino/*",
    "*/../../proyecto-vecino/*",
    "{..,src}/proyecto-vecino/*",
    join(base, "proyecto-vecino", "*"),
  ];
  for (const pattern of outside) {
    const res = await globTool.execute({ pattern }, ctx);
    expect(res.metadata?.blocked).toBe(true);
    expect(res.output).not.toContain("secreto.txt");
  }
});

test("dentro del proyecto sigue encontrando ficheros", async () => {
  for (const args of [
    { pattern: "**/a.ts" },
    { pattern: "{src,lib}/a.ts" },
    { pattern: "../src/*.ts", path: "lib" },
    // Whether Bun matches absolute patterns on Windows is its business, not ours.
    ...(process.platform === "win32" ? [] : [{ pattern: join(base, "proyecto", "src", "*.ts") }]),
  ]) {
    const res = await globTool.execute(args, ctx);
    expect(res.output).toBe(join(base, "proyecto", "src", "a.ts"));
  }
});
