/** A path that cannot be read is an error, never an empty result. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { grepTool } from "../grep.js";
import { listTool } from "../list.js";
import type { ToolContext } from "../index.js";

let dir: string;
let ctx: ToolContext;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "wabi-missing-path-")));
  ctx = { projectRoot: dir, sessionId: "s" } as ToolContext;
  writeFileSync(join(dir, "suma.js"), "export const suma = 1;\n");
  mkdirSync(join(dir, "vacia"));
  mkdirSync(join(dir, "cerrada"));
});
afterAll(() => {
  chmodSync(join(dir, "cerrada"), 0o755);
  rmSync(dir, { recursive: true, force: true });
});

describe("carpeta inexistente", () => {
  test("list lo dice, y no la da por vacia", async () => {
    const res = await listTool.execute({ path: "prueba/src" }, ctx);
    expect(res.metadata?.error).toBe(true);
    expect(res.output).toContain("does not exist");
    expect(res.output).not.toContain("empty");
  });

  test("grep lo dice, y no afirma que no haya coincidencias", async () => {
    const res = await grepTool.execute({ pattern: "suma", path: "prueba/src" }, ctx);
    expect(res.metadata?.error).toBe(true);
    expect(res.output).toContain("does not exist");
    expect(res.output).not.toContain("No matches");
  });
});

// chmod does not block reads for root or on Windows.
const canDeny = process.platform !== "win32" && process.getuid?.() !== 0;
test.if(canDeny)("una carpeta sin permiso de lectura es un error en las dos", async () => {
  chmodSync(join(dir, "cerrada"), 0o000);
  for (const res of [
    await listTool.execute({ path: "cerrada" }, ctx),
    await grepTool.execute({ pattern: "suma", path: "cerrada" }, ctx),
  ]) {
    expect(res.metadata?.error).toBe(true);
    expect(res.output).toContain("Cannot read");
  }
});

describe("lo que no debe cambiar", () => {
  test("una carpeta vacia de verdad sigue siendo vacia, sin error", async () => {
    const list = await listTool.execute({ path: "vacia" }, ctx);
    expect(list.metadata?.error).toBeUndefined();
    expect(list.output).toContain("empty");

    const grep = await grepTool.execute({ pattern: "suma", path: "vacia" }, ctx);
    expect(grep.metadata?.error).toBeUndefined();
    expect(grep.output).toContain("No matches");
  });

  test("una carpeta fuera del proyecto se deniega sin decir si existe", async () => {
    const res = await listTool.execute({ path: "../no-existe-wabi" }, ctx);
    expect(res.metadata?.blocked).toBe(true);
    expect(res.output).not.toContain("does not exist");
  });
});

describe("un fichero como ruta", () => {
  test("grep lo busca", async () => {
    const res = await grepTool.execute({ pattern: "suma", path: "suma.js" }, ctx);
    expect(res.metadata?.matches).toBe(1);
  });

  test("list remite a read", async () => {
    const res = await listTool.execute({ path: "suma.js" }, ctx);
    expect(res.metadata?.error).toBe(true);
    expect(res.output).toContain('"read"');
  });
});
