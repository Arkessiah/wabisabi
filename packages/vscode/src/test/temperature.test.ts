/**
 * Temperature: the VS Code setting when the person set it, else
 * ~/.wabisabi/config.jsonc, else 0.7. A value out of 0–2 is skipped.
 */
import { describe, it, beforeAll } from "bun:test";
import * as assert from "node:assert/strict";
import { vscodeMock } from "./vscode-mock";

let WabiSabiConfig: typeof import("../config").WabiSabiConfig;
beforeAll(async () => {
  ({ WabiSabiConfig } = await import("../config"));
});

function configWith(setting: { globalValue?: unknown; workspaceValue?: unknown }, fileTemperature?: unknown) {
  vscodeMock.workspace.getConfiguration = () => ({
    inspect: (key: string) => (key === "temperature" ? { defaultValue: 0.7, ...setting } : undefined),
  });
  const cfg = new WabiSabiConfig();
  cfg.getGlobalConfig = () => (fileTemperature === undefined ? null : { temperature: fileTemperature });
  return cfg;
}

describe("WabiSabiConfig.temperature", () => {
  it("is 0.7 when nothing is set", () => {
    assert.equal(configWith({}).temperature, 0.7);
  });

  it("takes config.jsonc when the setting was never touched", () => {
    assert.equal(configWith({}, 0.2).temperature, 0.2);
  });

  it("the setting wins over config.jsonc, and 0 counts as set", () => {
    assert.equal(configWith({ globalValue: 0 }, 0.9).temperature, 0);
  });

  it("the workspace setting wins over the user setting", () => {
    assert.equal(configWith({ globalValue: 1, workspaceValue: 0.3 }).temperature, 0.3);
  });

  it("skips a value out of range or not a number", () => {
    assert.equal(configWith({ globalValue: 5 }, 0.4).temperature, 0.4);
    assert.equal(configWith({}, "hot").temperature, 0.7);
  });
});
