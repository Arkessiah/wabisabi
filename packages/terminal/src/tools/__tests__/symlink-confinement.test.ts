/**
 * Git stores symlinks, so a cloned repo can bring one that points at ~/.ssh.
 * A path is inside the project only if the place it leads to is inside.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { configManager } from "../../config/index.js";
import { editTool } from "../edit.js";
import { globTool } from "../glob.js";
import { grepTool } from "../grep.js";
import { listTool } from "../list.js";
import { readTool } from "../read.js";
import { writeTool } from "../write.js";
import type { ToolContext, ToolResult } from "../index.js";

let base: string;
let root: string;
let ctx: ToolContext;
let permissions: ReturnType<typeof spyOn>;

// Write is off by default: without this, the denial would come from the permission.
beforeAll(() => {
  const merged = configManager.getMerged();
  permissions = spyOn(configManager, "getMerged").mockReturnValue({ ...merged, tools: { ...merged.tools, allowFileWrite: true } });
});
afterAll(() => permissions.mockRestore());

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "wabi-symlink-")));
  root = join(base, "proyecto");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(base, "fuera", "sub"), { recursive: true });
  writeFileSync(join(root, "src", "a.txt"), "clave=dentro\n");
  writeFileSync(join(base, "fuera", "x.txt"), "clave=ficticia\n");
  ctx = { projectRoot: root, sessionId: "s" };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const outside = () => readFileSync(join(base, "fuera", "x.txt"), "utf-8");

function expectBlocked(res: ToolResult) {
  expect(res.metadata.blocked).toBe(true);
  expect(res.output).not.toContain("ficticia");
}

describe.skipIf(process.platform === "win32")("enlaces que salen del proyecto", () => {
  beforeEach(() => {
    symlinkSync(join(base, "fuera"), join(root, "carpeta"));
    symlinkSync(join(base, "fuera", "x.txt"), join(root, "fichero.txt"));
    symlinkSync(join(base, "fuera", "nuevo.txt"), join(root, "roto.txt"));
  });

  test("no se lee ni se lista a traves de ellos", async () => {
    expectBlocked(await readTool.execute({ filePath: "carpeta/x.txt" }, ctx));
    expectBlocked(await readTool.execute({ filePath: "fichero.txt" }, ctx));
    expectBlocked(await listTool.execute({ path: "carpeta" }, ctx));
    expectBlocked(await grepTool.execute({ pattern: "clave", path: "carpeta" }, ctx));
    expectBlocked(await grepTool.execute({ pattern: "clave", path: "fichero.txt" }, ctx));
    expectBlocked(await globTool.execute({ pattern: "*", path: "carpeta" }, ctx));
    expectBlocked(await globTool.execute({ pattern: "carpeta/*" }, ctx));
  });

  test("una busqueda desde la raiz no entra en ellos", async () => {
    const grep = await grepTool.execute({ pattern: "clave" }, ctx);
    expect(grep.output).toContain("clave=dentro");
    expect(grep.output).not.toContain("ficticia");
    const glob = await globTool.execute({ pattern: "**/*.txt" }, ctx);
    expect(glob.output).toContain("a.txt");
    expect(glob.output).not.toContain("x.txt");
  });

  test("no se escribe ni se edita a traves de ellos", async () => {
    expectBlocked(await writeTool.execute({ filePath: "carpeta/x.txt", content: "pisado" }, ctx));
    expectBlocked(await writeTool.execute({ filePath: "fichero.txt", content: "pisado" }, ctx));
    expectBlocked(await writeTool.execute({ filePath: "carpeta/otra/b.txt", content: "b" }, ctx));
    expectBlocked(await editTool.execute({ filePath: "carpeta/x.txt", oldString: "clave", newString: "pisado", replaceAll: false }, ctx));
    expect(outside()).toBe("clave=ficticia\n");
    expect(existsSync(join(base, "fuera", "otra"))).toBe(false);
  });

  test("un enlace roto no sirve para crear el fichero fuera", async () => {
    expectBlocked(await writeTool.execute({ filePath: "roto.txt", content: "b" }, ctx));
    expect(existsSync(join(base, "fuera", "nuevo.txt"))).toBe(false);
  });

  test("lo que se comprueba es lo que se abre, tambien con '..' tras un enlace", async () => {
    symlinkSync(join(base, "fuera", "sub"), join(root, "sub"));
    // Lexically this is <root>/x.txt; opened as is, it would be fuera/x.txt.
    const res = await readTool.execute({ filePath: `${root}/sub/../x.txt` }, ctx);
    expect(res.metadata.error).toBe(true);
    expect(res.output).not.toContain("ficticia");
    await writeTool.execute({ filePath: `${root}/sub/../x.txt`, content: "b" }, ctx);
    expect(outside()).toBe("clave=ficticia\n");
  });
});

describe.skipIf(process.platform === "win32")("lo que sigue funcionando", () => {
  test("un enlace que se queda dentro del proyecto", async () => {
    symlinkSync(join(root, "src"), join(root, "alias"));
    expect((await readTool.execute({ filePath: "alias/a.txt" }, ctx)).output).toContain("clave=dentro");
    expect((await grepTool.execute({ pattern: "clave", path: "alias" }, ctx)).metadata.matches).toBe(1);
    await writeTool.execute({ filePath: "alias/b.txt", content: "b" }, ctx);
    expect(readFileSync(join(root, "src", "b.txt"), "utf-8")).toBe("b");
  });

  test("un proyecto abierto a traves de un enlace", async () => {
    symlinkSync(root, join(base, "acceso"));
    const linked = { ...ctx, projectRoot: join(base, "acceso") };
    expect((await readTool.execute({ filePath: "src/a.txt" }, linked)).output).toContain("clave=dentro");
    await writeTool.execute({ filePath: "nueva/carpeta/b.txt", content: "b" }, linked);
    expect(readFileSync(join(root, "nueva", "carpeta", "b.txt"), "utf-8")).toBe("b");
  });

  test("una ruta que no existe se dice como tal, no como acceso denegado", async () => {
    expect((await readTool.execute({ filePath: "src/no.txt" }, ctx)).title).toBe("File not found");
    expect((await readTool.execute({ filePath: "src/a.txt/no.txt" }, ctx)).title).toBe("File not found");
    expect((await listTool.execute({ path: "no/existe" }, ctx)).output).toContain("Path does not exist");
  });
});
