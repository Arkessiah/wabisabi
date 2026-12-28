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
  TreeItem: class {
    constructor(public label: string, public collapsibleState?: number) {}
  },
  TreeItemCollapsibleState: { None: 0 },
  InlineCompletionTriggerKind: { Invoke: 0, Automatic: 1 },
  Range: class {},
  InlineCompletionItem: class {
    constructor(public insertText: string) {}
  },
  InlineCompletionList: class {
    constructor(public items: unknown[]) {}
  },
  ThemeIcon: class {
    constructor(public id: string) {}
  },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
};
mock.module("vscode", () => vscodeMock);
