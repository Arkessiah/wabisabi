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
/** A provider whose next answer is `next.list`; `connected` collects what it reports. */
const view = (config: object, list: ModelList) => {
  const next = { list };
  const connected: boolean[] = [];
  let loads = 0;
  const provider = new mod.ModelsProvider(
    config as any,
    (c) => connected.push(c),
    async () => (loads++, next.list),
  );
  return { provider, next, connected, loads: () => loads };
};

describe("ModelsProvider", () => {
  it("lists Substratum's models and checks the current one", async () => {
    const config = fakeConfig("b");
    const { provider, connected, loads } = view(config, { models: ["a", "b:latest"], type: "substratum" });
    await provider.refresh();
    const marks = () => provider.getChildren().map((i) => [i.label, (i.iconPath as any).id]);
    assert.deepEqual(marks(), [["a", "circle-outline"], ["b:latest", "check"]]);
    assert.deepEqual(provider.getChildren()[0].command?.arguments, ["a", "substratum"]);
    assert.deepEqual(connected, [true]);
    // Moving the check mark asks nothing.
    config.setModel("a");
    assert.deepEqual(marks(), [["a", "check"], ["b:latest", "circle-outline"]]);
    assert.equal(loads(), 1);
  });

  it("is hidden when Substratum is not wanted", async () => {
    const lists: ModelList[] = [
      { models: ["local:7b"], type: "ollama" },
      { models: [], type: "ollama", error: "HTTP 503" },
      { models: [], error: 'privacy is "local"' },
    ];
    for (const list of lists) {
      const { provider, connected } = view(fakeConfig("m"), list);
      await provider.refresh();
      assert.deepEqual(provider.getChildren(), []);
      assert.deepEqual(connected, [false]);
    }
  });

  it("follows Substratum going away and coming back", async () => {
    const { provider, next, connected } = view(fakeConfig("a"), { models: ["a"], type: "substratum" });
    await provider.refresh();
    next.list = { models: [], error: "down" };
    await provider.refresh();
    assert.equal(provider.getChildren().length, 0);
    next.list = { models: ["a", "b"], type: "substratum" };
    await provider.refresh();
    assert.equal(provider.getChildren().length, 2);
    assert.deepEqual(connected, [true, false, true]);
  });

  it("says why Substratum does not answer, and offers signing in only where it helps", async () => {
    const cases = [
      ["signed-out", /Not signed in/, true],
      ["rejected", /expired or not valid/, true],
      ["server-error", /failing/, false],
      ["unreachable", /not reachable/, false],
    ] as const;
    for (const [kind, label, signIn] of cases) {
      // Also when Ollama answers in its place: its models are not Substratum's.
      const { provider, connected } = view(fakeConfig("m"), {
        models: ["local:7b"], type: "ollama", problem: { kind, detail: "the detail" },
      });
      await provider.refresh();
      const [reason, ...actions] = provider.getChildren();
      assert.match(String(reason.label), label);
      assert.equal(reason.tooltip, "the detail");
      assert.deepEqual(
        actions.map((a) => a.command?.command),
        signIn ? ["wabisabi.refreshModels", "wabisabi.onboarding"] : ["wabisabi.refreshModels"],
      );
      assert.deepEqual(connected, [true]);
    }
  });

  it("says so when Substratum answers with no models", async () => {
    const { provider, connected } = view(fakeConfig("m"), { models: [], type: "substratum" });
    await provider.refresh();
    const [item] = provider.getChildren();
    assert.match(String(item.label), /Substratum has no models/);
    assert.equal(item.command?.command, "wabisabi.refreshModels");
    assert.deepEqual(connected, [true]);
  });

  it("drops an answer that a later refresh overtook", async () => {
    const answers: Array<(l: ModelList) => void> = [];
    const provider = new mod.ModelsProvider(fakeConfig("m") as any, () => {}, () => new Promise((r) => answers.push(r)));
    const both = [provider.refresh(), provider.refresh()];
    answers[1]({ models: ["new"], type: "substratum" });
    answers[0]({ models: ["old"], type: "substratum" });
    await Promise.all(both);
    assert.deepEqual(provider.getChildren().map((i) => i.label), ["new"]);
  });
});

describe("the picked model reaches Substratum", () => {
  it("is the one the next message asks for", async () => {
    const { ChatService } = await import("../chat-service");
    const asked: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "GET") return Response.json({ data: [{ id: "a" }, { id: "b" }] });
        asked.push(((await req.json()) as { model: string }).model);
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      },
    });
    const config = {
      ...fakeConfig("a"),
      agent: "plan", strategy: "cloud", substratumEnabled: true, temperature: 0, maxTokens: 64,
      substratumUrl: `http://localhost:${server.port}`, isLocalOnly: () => false, ollamaUrl: "http://localhost:1",
      subagentSettings: () => ({ allowDelegate: false, maxPerMessage: 0 }),
    };
    try {
      const chat = new ChatService(config as any, "/tmp", {
        onToken: () => {}, onStatus: () => {}, onToolCall: () => {}, onError: () => {}, onNotice: () => {}, onTrace: () => {},
      }) as any;
      chat.providerManager.readAuthToken = () => ({}); // never the real session
      await chat.sendMessage("one");
      mod.setCurrentModel(config as any, "b", "substratum");
      await chat.sendMessage("two");
      assert.deepEqual(asked, ["a", "b"]);
    } finally {
      server.stop(true);
    }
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
    const config = { strategy: "local", isLocalOnly: () => false, ollamaUrl: url, model: "m", localModel: "" } as any;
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
