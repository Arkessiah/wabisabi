/** The Models view: what it lists, what it says when it cannot, and what a click changes. */
import { describe, it, beforeAll } from "bun:test";
import * as assert from "node:assert/strict";
import "./vscode-mock";
import type { ModelList } from "../models-provider";

let mod: typeof import("../models-provider");
beforeAll(async () => {
  mod = await import("../models-provider");
});

function fakeConfig(model: string, localModel = "") {
  return {
    model,
    localModel,
    setModel(m: string) { this.model = m; },
    setLocalModel(m: string) { this.localModel = m; },
  };
}
const view = (config: object, list: ModelList) => {
  let loads = 0;
  const provider = new mod.ModelsProvider(config as any, async () => (loads++, list));
  return { provider, loads: () => loads };
};

describe("ModelsProvider", () => {
  it("lists the models and checks the current one", async () => {
    const { provider } = view(fakeConfig("b"), { models: ["a", "b:latest"], type: "substratum" });
    const items = await provider.getChildren();
    assert.deepEqual(
      items.map((i) => [i.label, (i.iconPath as any).id]),
      [["a", "circle-outline"], ["b:latest", "check"]],
    );
    assert.deepEqual(items[0].command?.arguments, ["a", "substratum"]);
  });

  it("tells an empty server from one that could not be asked", async () => {
    const [empty] = await view(fakeConfig("m"), { models: [], type: "substratum" }).provider.getChildren();
    assert.match(String(empty.label), /Substratum has no models/);
    const [failed] = await view(fakeConfig("m"), { models: [], error: "HTTP 503" }).provider.getChildren();
    assert.match(String(failed.label), /Could not list models/);
    assert.equal(failed.tooltip, "HTTP 503");
    assert.equal(failed.command?.command, "wabisabi.refreshModels");
  });

  it("asks again on refresh, not on redraw", async () => {
    const { provider, loads } = view(fakeConfig("a"), { models: ["a"], type: "ollama" });
    await provider.getChildren();
    provider.redraw();
    await provider.getChildren();
    assert.equal(loads(), 1);
    provider.refresh();
    await provider.getChildren();
    assert.equal(loads(), 2);
  });
});

describe("setCurrentModel", () => {
  it("changes localModel only on Ollama with one set", () => {
    const both = fakeConfig("cloud", "local");
    mod.setCurrentModel(both as any, "x", "ollama");
    assert.deepEqual([both.model, both.localModel], ["cloud", "x"]);
    mod.setCurrentModel(both as any, "y", "substratum");
    assert.deepEqual([both.model, both.localModel], ["y", "x"]);
    const one = fakeConfig("cloud");
    mod.setCurrentModel(one as any, "z", "ollama");
    assert.deepEqual([one.model, one.localModel], ["z", ""]);
  });
});

describe("listProviderModels", () => {
  it("returns a live server's models, and the reason when listing fails", async () => {
    let calls = 0;
    // Each listing makes two requests: the provider probe, then the list. The fourth fails.
    const server = Bun.serve({
      port: 0,
      fetch: () => (++calls === 4 ? new Response("no", { status: 503 }) : Response.json({ data: [{ id: "a" }] })),
    });
    const url = `http://localhost:${server.port}`;
    const config = { strategy: "local", ollamaUrl: url, model: "m", localModel: "" } as any;
    try {
      assert.deepEqual(await mod.listProviderModels(config), { models: ["a"], type: "ollama" });
      const failed = await mod.listProviderModels(config);
      assert.deepEqual([failed.models, failed.type], [[], "ollama"]);
      assert.match(failed.error ?? "", /HTTP 503/);
    } finally {
      server.stop(true);
    }
  });
});
