/**
 * write, edit and bash in the extension: config.jsonc's allowFileWrite /
 * allowBash, or a question in a modal. The denied cases are the ones that
 * protect the person, so each tool has one.
 */
import { describe, it, beforeAll, beforeEach } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import "./vscode-mock";
import type { ConfirmAnswer, GatedPermission } from "../tool-executor";

let ToolExecutor: typeof import("../tool-executor").ToolExecutor;
let WabiSabiConfig: typeof import("../config").WabiSabiConfig;
beforeAll(async () => {
  ({ ToolExecutor } = await import("../tool-executor"));
  ({ WabiSabiConfig } = await import("../config"));
});

const REJECTED = "Tool call was rejected by the user.";

/** A gate that answers from a script and records every question. */
function gate(perms: Partial<Record<GatedPermission, boolean>>, answers: ConfirmAnswer[] = [], local = false) {
  const asked: { title: string; detail: string; allowSession: boolean }[] = [];
  return {
    asked,
    gate: {
      permissions: () => perms,
      isLocalOnly: () => local,
      confirm: async (title: string, detail: string, allowSession: boolean) => {
        asked.push({ title, detail, allowSession });
        return answers.shift() ?? "deny";
      },
    },
  };
}

let workspace: string;
const file = (name: string) => path.join(workspace, name);
const write = (name: string, content = "hi") => JSON.stringify({ filePath: name, content });
const bash = (command: string) => JSON.stringify({ command });

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-perm-"));
});

describe("write and edit without allowFileWrite", () => {
  it("asks, and a denial writes nothing and tells the model", async () => {
    const g = gate({});
    const res = await new ToolExecutor(workspace, g.gate).execute("write", write("a.txt"), "build");
    assert.equal(res.output, REJECTED);
    assert.equal(fs.existsSync(file("a.txt")), false);
    assert.equal(g.asked.length, 1);
    assert.match(g.asked[0].detail, /a\.txt/);
  });

  it("allowFileWrite: false is the same as absent: it asks", async () => {
    const g = gate({ allowFileWrite: false });
    await new ToolExecutor(workspace, g.gate).execute("write", write("a.txt"), "build");
    assert.equal(g.asked.length, 1);
    assert.equal(fs.existsSync(file("a.txt")), false);
  });

  it("a denied edit leaves the file as it was", async () => {
    fs.writeFileSync(file("e.txt"), "old");
    const g = gate({});
    const res = await new ToolExecutor(workspace, g.gate).execute(
      "edit",
      JSON.stringify({ filePath: "e.txt", search: "old", replace: "new" }),
      "build",
    );
    assert.equal(res.output, REJECTED);
    assert.equal(fs.readFileSync(file("e.txt"), "utf-8"), "old");
  });

  it("does not ask for an edit that cannot apply", async () => {
    fs.writeFileSync(file("e.txt"), "old");
    const g = gate({});
    await new ToolExecutor(workspace, g.gate).execute(
      "edit",
      JSON.stringify({ filePath: "e.txt", search: "missing", replace: "new" }),
      "build",
    );
    assert.equal(g.asked.length, 0);
  });

  it("'once' allows this call only", async () => {
    const g = gate({}, ["once", "deny"]);
    const ex = new ToolExecutor(workspace, g.gate);
    await ex.execute("write", write("a.txt"), "build");
    await ex.execute("write", write("b.txt"), "build");
    assert.equal(fs.existsSync(file("a.txt")), true);
    assert.equal(fs.existsSync(file("b.txt")), false);
    assert.equal(g.asked.length, 2);
  });

  it("'session' stops asking until the chat is cleared", async () => {
    const g = gate({}, ["session", "deny"]);
    const ex = new ToolExecutor(workspace, g.gate);
    await ex.execute("write", write("a.txt"), "build");
    await ex.execute("write", write("b.txt"), "build");
    assert.equal(g.asked.length, 1);
    assert.equal(fs.existsSync(file("b.txt")), true);

    ex.resetSessionGrants();
    await ex.execute("write", write("c.txt"), "build");
    assert.equal(g.asked.length, 2);
    assert.equal(fs.existsSync(file("c.txt")), false);
  });

  it("a session grant for files does not cover bash", async () => {
    const g = gate({}, ["session", "deny"]);
    const ex = new ToolExecutor(workspace, g.gate);
    await ex.execute("write", write("a.txt"), "build");
    const res = await ex.execute("bash", bash(`touch ${file("ran")}`), "build");
    assert.equal(res.output, REJECTED);
    assert.equal(fs.existsSync(file("ran")), false);
  });
});

describe("write with allowFileWrite: true", () => {
  it("writes without asking", async () => {
    const g = gate({ allowFileWrite: true });
    await new ToolExecutor(workspace, g.gate).execute("write", write("a.txt"), "build");
    assert.equal(fs.readFileSync(file("a.txt"), "utf-8"), "hi");
    assert.equal(g.asked.length, 0);
  });
});

describe("bash", () => {
  it("without allowBash asks, and a denial runs nothing", async () => {
    const g = gate({});
    const res = await new ToolExecutor(workspace, g.gate).execute("bash", bash(`touch ${file("ran")}`), "build");
    assert.equal(res.output, REJECTED);
    assert.equal(fs.existsSync(file("ran")), false);
    assert.equal(g.asked[0].detail, `touch ${file("ran")}`);
  });

  it("with allowBash runs without asking", async () => {
    const g = gate({ allowBash: true });
    await new ToolExecutor(workspace, g.gate).execute("bash", bash(`touch ${file("ran")}`), "build");
    assert.equal(fs.existsSync(file("ran")), true);
    assert.equal(g.asked.length, 0);
  });

  it("a destructive command asks even with allowBash, and only 'once' is offered", async () => {
    fs.mkdirSync(file("keep"));
    const g = gate({ allowBash: true });
    const res = await new ToolExecutor(workspace, g.gate).execute("bash", bash(`rm -rf ${file("keep")}`), "build");
    assert.equal(res.output, REJECTED);
    assert.equal(fs.existsSync(file("keep")), true);
    assert.equal(g.asked[0].allowSession, false);
  });

  it("a session grant does not cover a destructive command", async () => {
    fs.mkdirSync(file("keep"));
    const g = gate({}, ["session", "deny"]);
    const ex = new ToolExecutor(workspace, g.gate);
    await ex.execute("bash", bash("true"), "build");
    await ex.execute("bash", bash(`rm -rf ${file("keep")}`), "build");
    assert.equal(g.asked.length, 2);
    assert.equal(fs.existsSync(file("keep")), true);
  });
});

describe('bash when privacy is "local"', () => {
  const touch = () => bash(`touch ${file("ran")}`);

  it("asks even with allowBash, offers only 'once', and a denial runs nothing", async () => {
    const g = gate({ allowBash: true }, ["deny"], true);
    const res = await new ToolExecutor(workspace, g.gate).execute("bash", touch(), "build");
    assert.equal(res.output, REJECTED);
    assert.equal(fs.existsSync(file("ran")), false);
    assert.equal(g.asked[0].allowSession, false);
    assert.match(g.asked[0].title, /Privacy is "local"/);
  });

  it("a session grant given before does not cover it", async () => {
    let local = false;
    const g = gate({}, ["session", "deny"]);
    const ex = new ToolExecutor(workspace, { ...g.gate, isLocalOnly: () => local });
    await ex.execute("bash", bash("true"), "build");
    local = true;
    await ex.execute("bash", touch(), "build");
    assert.equal(g.asked.length, 2);
    assert.equal(fs.existsSync(file("ran")), false);
  });

  it("runs once the person says yes, and does not ask more for files", async () => {
    const g = gate({ allowFileWrite: true }, ["once"], true);
    const ex = new ToolExecutor(workspace, g.gate);
    await ex.execute("bash", touch(), "build");
    await ex.execute("write", write("a.txt"), "build");
    assert.equal(fs.existsSync(file("ran")), true);
    assert.equal(g.asked.length, 1);
  });
});

describe("WabiSabiConfig.toolPermissions reads the global config only", () => {
  let home: string;
  const writeConfig = (dir: string, text: string) => {
    fs.mkdirSync(path.join(dir, ".wabisabi"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".wabisabi", "config.jsonc"), text);
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-home-"));
  });

  it("reads tools.allowFileWrite and tools.allowBash, comments allowed", () => {
    writeConfig(home, `{
      // granted on purpose
      "tools": { "allowFileWrite": true, "allowBash": false }
    }`);
    assert.deepEqual(new WabiSabiConfig().toolPermissions(home), { allowFileWrite: true, allowBash: false });
  });

  it("only a real true grants: a string does not", () => {
    writeConfig(home, `{ "tools": { "allowFileWrite": "true", "allowBash": 1 } }`);
    assert.deepEqual(new WabiSabiConfig().toolPermissions(home), { allowFileWrite: false, allowBash: false });
  });

  it("grants nothing when the file is missing or broken", () => {
    assert.deepEqual(new WabiSabiConfig().toolPermissions(home), {});
    writeConfig(home, "{ not json");
    assert.deepEqual(new WabiSabiConfig().toolPermissions(home), {});
  });

  it("sees a change at once, without reloading", () => {
    const cfg = new WabiSabiConfig();
    writeConfig(home, `{ "tools": { "allowBash": true } }`);
    assert.equal(cfg.toolPermissions(home).allowBash, true);
    writeConfig(home, `{ "tools": { "allowBash": false } }`);
    assert.equal(cfg.toolPermissions(home).allowBash, false);
  });

  it("ignores a project's .wabisabi/config.jsonc, even from inside the project", () => {
    writeConfig(workspace, `{ "tools": { "allowBash": true } }`);
    const cwd = process.cwd();
    process.chdir(workspace);
    try {
      assert.notEqual(new WabiSabiConfig().toolPermissions(home).allowBash, true);
    } finally {
      process.chdir(cwd);
    }
  });
});
