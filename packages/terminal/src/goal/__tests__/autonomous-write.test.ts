/**
 * Where an unattended write may land: inside the isolated copy and nowhere else.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isCallAllowed } from "../autonomous-policy.js";

let base: string;
let root: string;
const write = (filePath: unknown, tool = "write") => isCallAllowed("inherit", tool, { filePath }, { root }).allowed;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "wabi-policy-"));
  root = join(base, "copia");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(base, "original"));
  writeFileSync(join(root, ".git"), "gitdir: /x\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("escritura autonoma", () => {
  test("dentro de la copia, tambien en carpetas que aun no existen", () => {
    expect(write("src/a.ts")).toBe(true);
    expect(write("nueva/carpeta/a.ts")).toBe(true);
    expect(write(join(root, "src", "a.ts"), "edit")).toBe(true);
    expect(write(".gitignore")).toBe(true);
    expect(write("..datos/a.ts")).toBe(true);
  });

  test("fuera de la copia no, ni siquiera en el proyecto original", () => {
    expect(write(join(base, "original", "a.ts"))).toBe(false);
    expect(write("../original/a.ts", "edit")).toBe(false);
    expect(write("src/../../original/a.ts")).toBe(false);
    expect(write(undefined)).toBe(false);
  });

  test("el .git de la copia no: reescribirlo cambiaria la config de git", () => {
    for (const p of [".git", ".GIT", ".git/config", "src/.git/config", ".git.", "git~1"]) {
      expect({ p, ok: write(p) }).toEqual({ p, ok: false });
    }
  });

  test.skipIf(process.platform === "win32")("un enlace simbolico no sirve para salir", () => {
    symlinkSync(join(base, "original"), join(root, "enlace"));
    expect(write("enlace/a.ts")).toBe(false);
    symlinkSync(join(base, "original", "nuevo.ts"), join(root, "roto.ts"));
    expect(write("roto.ts")).toBe(false);
  });

  test("sin copia aislada no se escribe en ningun sitio", () => {
    expect(isCallAllowed("inherit", "write", { filePath: "a.ts" }).allowed).toBe(false);
  });

  test("en read-only no se escribe aunque haya copia", () => {
    expect(isCallAllowed("read-only", "write", { filePath: "a.ts" }, { root }).allowed).toBe(false);
  });
});
