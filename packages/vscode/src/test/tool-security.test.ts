/**
 * The read-only tools run without asking, so they must neither execute anything
 * nor read outside the workspace, whatever the model writes in their arguments.
 */
import { describe, it, beforeAll, beforeEach, afterEach } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import "./vscode-mock";

let ToolExecutor: typeof import("../tool-executor").ToolExecutor;
let ripgrepArgs: typeof import("../tool-executor").ripgrepArgs;
beforeAll(async () => {
  ({ ToolExecutor, ripgrepArgs } = await import("../tool-executor"));
});

let base: string;
let workspace: string;

const run = async (tool: string, args: object) =>
  (await new ToolExecutor(workspace, { permissions: () => ({}), confirm: async () => "deny" }).execute(tool, JSON.stringify(args), "plan")).output;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-sec-")));
  workspace = path.join(base, "repo");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "a.txt"), "hola 'mundo'\n");
  fs.mkdirSync(path.join(base, "repo-vecino"));
  fs.writeFileSync(path.join(base, "repo-vecino", "x.txt"), "clave=ficticia\n");
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("grep does not execute its arguments", () => {
  it("a quote in the pattern or in include runs nothing", async () => {
    const payload = "x'; touch MARCA; echo '";
    await run("grep", { pattern: payload });
    await run("grep", { pattern: "hola", include: payload });
    assert.equal(fs.existsSync(path.join(workspace, "MARCA")), false);
  });

  it("a pattern with a quote is searched as text", async () => {
    assert.match(await run("grep", { pattern: "'mundo'" }), /a\.txt/);
  });

  it("arguments shaped like options cannot become rg options", () => {
    const argv = ripgrepArgs("--pre=./malo", "/repo", "--pre=./malo");
    assert.deepEqual(argv.slice(argv.indexOf("--")), ["--", "--pre=./malo", "/repo"]);
    assert.ok(argv.slice(0, argv.indexOf("--")).includes("--glob=--pre=./malo"));
  });
});

describe("paths stay inside the workspace", () => {
  it("a sibling folder with the same prefix is outside", async () => {
    assert.match(await run("read", { filePath: "../repo-vecino/x.txt" }), /outside workspace/);
    for (const tool of ["grep", "glob", "list"]) {
      const out = await run(tool, { pattern: "clave", path: "../repo-vecino" });
      assert.match(out, /outside workspace/);
    }
  });

  it("the parent and absolute outside paths are denied", async () => {
    assert.match(await run("list", { path: ".." }), /outside workspace/);
    assert.match(await run("read", { filePath: path.join(base, "repo-vecino", "x.txt") }), /outside workspace/);
  });

  it("the root itself, and names that begin with two dots, are inside", async () => {
    fs.writeFileSync(path.join(workspace, "..raro"), "dentro\n");
    assert.match(await run("list", { path: "." }), /a\.txt/);
    assert.match(await run("read", { filePath: "..raro" }), /dentro/);
    assert.match(await run("read", { filePath: path.join(workspace, "a.txt") }), /hola/);
  });
});
