/**
 * One `vscode` stand-in for every test file: bun's module mocks are global, so
 * separate mocks per file would override each other. A namespace import keeps
 * the top-level keys it saw first, so tests fill in the nested objects only.
 */
import { mock } from "bun:test";

export const vscodeMock = {
  window: {} as Record<string, any>,
  commands: {} as Record<string, any>,
  workspace: {} as Record<string, any>,
};
mock.module("vscode", () => vscodeMock);
