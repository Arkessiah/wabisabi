/** grep shows file contents, so it must be confined exactly like read. */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { grepTool } from "../grep.js";
import type { ToolContext } from "../index.js";

let base: string;
let ctx: ToolContext;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "wabi-grep-")));
  // "proyecto-vecino" shares the prefix: a startsWith check would let it through.
  for (const name of ["proyecto/src", "proyecto-vecino"]) mkdirSync(join(base, name), { recursive: true });
  writeFileSync(join(base, "proyecto-vecino", "x.txt"), "clave=ficticia\n");
  writeFileSync(join(base, "proyecto", "src", "a.txt"), "clave=dentro\n");
  ctx = { projectRoot: join(base, "proyecto"), sessionId: "s" } as ToolContext;
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("deniega rutas de fuera del proyecto, sin mostrar su contenido", async () => {
  const outside = [
    "..",
    "../proyecto-vecino",
    "../proyecto-vecino/x.txt",
    "src/../../proyecto-vecino",
    join(base, "proyecto-vecino"),
  ];
  for (const path of outside) {
    const res = await grepTool.execute({ pattern: "clave", path }, ctx);
    expect(res.metadata?.blocked).toBe(true);
    expect(res.output).not.toContain("ficticia");
  }
});

test("dentro del proyecto sigue buscando, con ruta relativa, absoluta o sin ruta", async () => {
  for (const path of [undefined, "src", join(base, "proyecto", "src")]) {
    const res = await grepTool.execute({ pattern: "clave", ...(path ? { path } : {}) }, ctx);
    expect(res.metadata?.matches).toBe(1);
    expect(res.output).toContain("clave=dentro");
  }
});
