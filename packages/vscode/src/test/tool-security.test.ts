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
  (await new ToolExecutor(workspace, { permissions: () => ({}), isLocalOnly: () => false, confirm: async () => "deny" }).execute(tool, JSON.stringify(args), "plan")).output;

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

// Git stores symlinks, so a cloned repo can bring one that points at ~/.ssh.
describe.skipIf(process.platform === "win32")("symlinks cannot leave the workspace", () => {
  let asked = 0;
  const runAllowed = async (tool: string, args: object) => {
    asked = 0;
    const confirm = async () => { asked++; return "once" as const; };
    return (await new ToolExecutor(workspace, { permissions: () => ({}), isLocalOnly: () => false, confirm }).execute(tool, JSON.stringify(args), "build")).output;
  };
  const neighbour = () => fs.readFileSync(path.join(base, "repo-vecino", "x.txt"), "utf-8");

  beforeEach(() => {
    fs.symlinkSync(path.join(base, "repo-vecino"), path.join(workspace, "carpeta"));
    fs.symlinkSync(path.join(base, "repo-vecino", "x.txt"), path.join(workspace, "fichero.txt"));
    fs.symlinkSync(path.join(base, "repo-vecino", "nuevo.txt"), path.join(workspace, "roto.txt"));
  });

  it("nothing is read or listed through them", async () => {
    for (const filePath of ["carpeta/x.txt", "fichero.txt"]) {
      assert.match(await run("read", { filePath }), /outside workspace/);
    }
    for (const tool of ["grep", "glob", "list"]) {
      assert.match(await run(tool, { pattern: "clave", path: "carpeta" }), /outside workspace/);
    }
  });

  it("a search from the root skips them, with rg and without it", async () => {
    assert.equal(await run("grep", { pattern: "clave" }), "No matches");
    const PATH = process.env.PATH;
    process.env.PATH = "";
    try {
      assert.equal(await run("grep", { pattern: "clave" }), "No matches");
      assert.match(await run("grep", { pattern: "mundo" }), /a\.txt/);
    } finally {
      process.env.PATH = PATH;
    }
  });

  it("nothing is written through them, and the user is not even asked", async () => {
    for (const [tool, args] of [
      ["write", { filePath: "carpeta/x.txt", content: "pisado" }],
      ["write", { filePath: "fichero.txt", content: "pisado" }],
      ["write", { filePath: "roto.txt", content: "pisado" }],
      ["edit", { filePath: "carpeta/x.txt", search: "clave", replace: "pisado" }],
    ] as const) {
      assert.match(await runAllowed(tool, args), /outside workspace/);
      assert.equal(asked, 0);
    }
    assert.equal(neighbour(), "clave=ficticia\n");
    assert.equal(fs.existsSync(path.join(base, "repo-vecino", "nuevo.txt")), false);
  });

  it("a link that stays inside, and a workspace opened through a link, still work", async () => {
    fs.mkdirSync(path.join(workspace, "src"));
    fs.symlinkSync(path.join(workspace, "src"), path.join(workspace, "alias"));
    await runAllowed("write", { filePath: "alias/b.txt", content: "b" });
    assert.equal(fs.readFileSync(path.join(workspace, "src", "b.txt"), "utf-8"), "b");
    fs.symlinkSync(workspace, path.join(base, "acceso"));
    workspace = path.join(base, "acceso");
    assert.match(await run("read", { filePath: "a.txt" }), /hola/);
    await runAllowed("write", { filePath: "nueva/carpeta/c.txt", content: "c" });
    assert.equal(fs.readFileSync(path.join(base, "repo", "nueva", "carpeta", "c.txt"), "utf-8"), "c");
  });
});
