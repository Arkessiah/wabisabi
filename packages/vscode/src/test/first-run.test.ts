/**
 * First-run prompt: once signed in, closing VS Code must not bring the
 * welcome wizard back.
 */

import { describe, it, beforeAll, afterAll } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { vscodeMock } from "./vscode-mock";

let prompts = 0;
vscodeMock.window.showInformationMessage = async () => {
  prompts++;
  return undefined;
};
vscodeMock.commands.executeCommand = async () => undefined;

// Throwaway paths: the real ~/.wabisabi is never touched.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wabi-first-run-"));
const paths = { marker: path.join(dir, ".onboarded"), authFile: path.join(dir, "auth.json") };

let hasAccount: typeof import("../onboarding").hasAccount;
let checkFirstRun: typeof import("../onboarding").checkFirstRun;
let writeStoredAuth: typeof import("../auth-store").writeStoredAuth;

beforeAll(async () => {
  ({ checkFirstRun, hasAccount } = await import("../onboarding"));
  ({ writeStoredAuth } = await import("../auth-store"));
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("checkFirstRun", () => {
  it("asks when there is no login and no marker", async () => {
    prompts = 0;
    await checkFirstRun({} as any, {} as any, paths);
    assert.equal(prompts, 1);
    // Closing the notice is no way in.
    assert.equal(hasAccount(paths), false);
    assert.equal(fs.existsSync(paths.marker), false);
  });

  it("does not ask when a login is stored, and records the marker", async () => {
    writeStoredAuth({ provider: "substratum", accessToken: "sk-test-key-123456" }, paths.authFile);
    prompts = 0;
    await checkFirstRun({} as any, {} as any, paths);
    assert.equal(prompts, 0);
    assert.equal(fs.existsSync(paths.marker), true);
  });

  it("does not ask once the marker exists", async () => {
    fs.rmSync(paths.authFile);
    assert.equal(hasAccount(paths), true);
    prompts = 0;
    await checkFirstRun({} as any, {} as any, paths);
    assert.equal(prompts, 0);
  });
});
