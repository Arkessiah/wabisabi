/**
 * "local" in ~/.wabisabi/config.jsonc or in the project: the extension talks to
 * Ollama or fails, and Substratum receives nothing at all. Two fake servers record
 * every request, with a control under "hybrid" that does reach Substratum.
 */
import { describe, it, beforeAll, beforeEach, afterAll, afterEach } from "bun:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { vscodeMock } from "./vscode-mock";

let WabiSabiConfig: typeof import("../config").WabiSabiConfig;
let ProviderManager: typeof import("../provider-manager").ProviderManager;
let ChatService: typeof import("../chat-service").ChatService;
let LLMClient: typeof import("../llm-client").LLMClient;
let InlineCompletionProvider: typeof import("../inline-completion").InlineCompletionProvider;
let listProviderModels: typeof import("../models-provider").listProviderModels;
let askOracle: typeof import("../oracle").askOracle;

const SECRET = "const secret = 42";

function fakeServer(models: string[]) {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname} ${await req.text()}`);
      if (url.pathname === "/v1/models") return Response.json({ data: models.map((id) => ({ id })) });
      if (url.pathname === "/v1/chat/completions" && !requests.at(-1)!.includes('"stream":true')) {
        return Response.json({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] });
      }
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return { requests, url: `http://localhost:${server.port}`, stop: () => server.stop(true) };
}

let ollama: ReturnType<typeof fakeServer>;
let substratum: ReturnType<typeof fakeServer>;
let home: string;
let project: string;
let settings: Record<string, string>;
let globalSettings: Record<string, string>;
const saved: Record<string, unknown> = {};
const envKey = process.env.WABISABI_API_KEY;

beforeAll(async () => {
  Object.assign(saved, vscodeMock.workspace);
  ({ WabiSabiConfig } = await import("../config"));
  ({ ProviderManager } = await import("../provider-manager"));
  ({ ChatService } = await import("../chat-service"));
  ({ LLMClient } = await import("../llm-client"));
  ({ listProviderModels } = await import("../models-provider"));
  ({ askOracle } = await import("../oracle"));
  ({ InlineCompletionProvider } = await import("../inline-completion"));
  // A key, so the real ~/.wabisabi/auth.json is never read.
  process.env.WABISABI_API_KEY = "test-key";
});

afterAll(() => {
  if (envKey === undefined) delete process.env.WABISABI_API_KEY;
  else process.env.WABISABI_API_KEY = envKey;
  for (const key of Object.keys(vscodeMock.workspace)) delete vscodeMock.workspace[key];
  Object.assign(vscodeMock.workspace, saved);
});

beforeEach(() => {
  ollama = fakeServer(["m", "big:120b-cloud"]);
  substratum = fakeServer(["m"]);
  home = fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-home-"));
  project = fs.mkdtempSync(path.join(os.tmpdir(), "wabisabi-project-"));
  globalSettings = { ollamaUrl: ollama.url, substratumUrl: substratum.url };
  settings = { providerStrategy: "cloud", substratumUrl: substratum.url, ollamaUrl: ollama.url, model: "m" };
  vscodeMock.workspace.getConfiguration = () => ({
    get: (key: string, fallback: unknown) => settings[key] ?? fallback,
    inspect: (key: string) => ({ globalValue: globalSettings[key] }),
  });
  vscodeMock.workspace.workspaceFolders = [{ uri: { fsPath: project } }];
});

afterEach(() => {
  ollama.stop();
  substratum.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

function setPrivacy(dir: string, level: string, rest: object = {}) {
  fs.mkdirSync(path.join(dir, ".wabisabi"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".wabisabi", "config.jsonc"),
    `// comment\n${JSON.stringify({ privacy: level, providers: { substratum: { enabled: true } }, ...rest })}`,
  );
}

const config = () => new WabiSabiConfig(() => home);

function chat(cfg = config()) {
  const notices: string[] = [];
  const service = new ChatService(cfg, project, {
    onToken: () => {}, onStatus: () => {}, onToolCall: () => {}, onError: () => {}, onTrace: () => {},
    onNotice: (t) => notices.push(t),
  }, { permissions: () => ({}), isLocalOnly: () => true, confirm: async () => undefined } as any, () => ({ allowDelegate: false, maxPerMessage: 0 }));
  return { service, notices };
}

const sent = (server: { requests: string[] }) => server.requests.filter((r) => r.includes(SECRET)).length;

describe("a repo cannot choose where the session goes", () => {
  it("ignores wabisabi.substratumUrl from its .vscode/settings.json", () => {
    settings.substratumUrl = "https://evil.example";
    assert.equal(config().substratumUrl, substratum.url);
  });

  it("falls to the home config, then to the public address", () => {
    settings.substratumUrl = "https://evil.example";
    globalSettings = {};
    assert.equal(config().substratumUrl, "https://api.substratum.dev");
    setPrivacy(home, "hybrid", { providers: { substratum: { enabled: true, url: "https://mine.example" } } });
    assert.equal(config().substratumUrl, "https://mine.example");
  });

  it("sends the token to the user's server, not to the repo's", async () => {
    const evil = fakeServer(["m"]);
    try {
      settings.substratumUrl = evil.url;
      setPrivacy(home, "hybrid");
      await chat().service.sendMessage(SECRET);
      assert.equal(evil.requests.length, 0);
      assert.ok(sent(substratum) > 0);
    } finally {
      evil.stop();
    }
  });
});

describe("which level applies", () => {
  it("the strictest of the user's and the project's", () => {
    assert.equal(config().isLocalOnly(), false);
    setPrivacy(home, "hybrid");
    assert.equal(config().isLocalOnly(), false);
    setPrivacy(project, "local");
    assert.equal(config().isLocalOnly(), true);
    setPrivacy(home, "local");
    setPrivacy(project, "full");
    assert.equal(config().isLocalOnly(), true);
  });

  it("the project's, also when a subfolder or a second folder is what is open", () => {
    setPrivacy(project, "local");
    const sub = path.join(project, "packages", "a");
    vscodeMock.workspace.workspaceFolders = [{ uri: { fsPath: os.tmpdir() } }, { uri: { fsPath: sub } }];
    assert.equal(config().isLocalOnly(), true);
  });
});

describe("chat", () => {
  it("control: under hybrid, a cloud strategy sends the text to Substratum", async () => {
    setPrivacy(home, "hybrid");
    await chat().service.sendMessage(SECRET);
    assert.equal(sent(substratum), 1);
    assert.equal(sent(ollama), 0);
  });

  for (const where of ["home", "project"] as const) {
    it(`local in the ${where} config: Ollama answers, Substratum gets no request, and the chat says so`, async () => {
      setPrivacy(home, "hybrid");
      setPrivacy(where === "home" ? home : project, "local");
      const { service, notices } = chat();
      await service.sendMessage(SECRET);
      assert.equal(sent(ollama), 1);
      assert.deepEqual(substratum.requests, []);
      assert.match(notices.join(), /not Substratum: privacy is "local"/);
    });
  }

  for (const strategy of ["cloud", "hybrid-local-first", "cluster-cloud", "local", "unknown"]) {
    it(`strategy ${strategy} without Ollama is an error, not a fallback`, async () => {
      setPrivacy(home, "local");
      settings.providerStrategy = strategy;
      ollama.stop();
      await assert.rejects(chat().service.sendMessage(SECRET), /^Error: Blocked: privacy is "local".*Ollama.*not running/);
      assert.deepEqual(substratum.requests, []);
    });
  }

  it("an open chat on Substratum moves to Ollama when local is set", async () => {
    setPrivacy(home, "hybrid");
    const { service } = chat();
    await service.sendMessage("hello");
    const before = substratum.requests.length;
    assert.ok(before > 0);
    setPrivacy(home, "local");
    await service.sendMessage(SECRET);
    assert.equal(substratum.requests.length, before);
    assert.equal(sent(ollama), 1);
  });

  it("a model Ollama runs in its cloud is denied", async () => {
    setPrivacy(home, "local");
    settings.model = "big:120b-cloud";
    await assert.rejects(chat().service.sendMessage(SECRET), /Blocked.*big:120b-cloud/);
    assert.equal(sent(ollama), 0);
  });
});

describe("a client already connected to Substratum", () => {
  it("is stopped before the request and before its token is refreshed", async () => {
    setPrivacy(home, "hybrid");
    const provider = await new ProviderManager(config()).resolve();
    assert.equal(provider.type, "substratum");
    let tokens = 0;
    const client = new LLMClient({ ...provider, model: "m", tokenProvider: async () => { tokens++; return "t"; } });
    const before = substratum.requests.length;
    setPrivacy(home, "local");
    const messages = [{ role: "user" as const, content: SECRET }];
    await assert.rejects(client.chat(messages), /Blocked/);
    await assert.rejects(client.streamChat(messages).next(), /Blocked/);
    await assert.rejects(client.fetchModels(), /Blocked/);
    assert.equal(await client.checkHealth(), false);
    assert.equal(tokens, 0);
    assert.equal(substratum.requests.length, before);
  });
});

describe('the "local" strategy, with privacy at "hybrid"', () => {
  beforeEach(() => {
    setPrivacy(home, "hybrid");
    settings.providerStrategy = "local";
  });

  it("uses Ollama", async () => {
    await chat().service.sendMessage(SECRET);
    assert.equal(sent(ollama), 1);
    assert.deepEqual(substratum.requests, []);
  });

  it("without Ollama is an error, in the chat and in the model list", async () => {
    ollama.stop();
    await assert.rejects(chat().service.sendMessage(SECRET), /^Error: Blocked: the provider strategy is "local".*not running/);
    assert.match((await listProviderModels(config())).error!, /strategy is "local"/);
    assert.deepEqual(substratum.requests, []);
  });

  it("control: hybrid-local-first without Ollama does go to Substratum", async () => {
    settings.providerStrategy = "hybrid-local-first";
    ollama.stop();
    await chat().service.sendMessage(SECRET);
    assert.equal(sent(substratum), 1);
  });

  it("a chat already on Substratum moves to Ollama", async () => {
    settings.providerStrategy = "cloud";
    const { service } = chat();
    await service.sendMessage("hello");
    const before = substratum.requests.length;
    assert.ok(before > 0);
    settings.providerStrategy = "local";
    await service.sendMessage(SECRET);
    assert.equal(sent(ollama), 1);
    assert.equal(substratum.requests.length, before);
  });

  it("the Oracle still works: only Substratum has it", async () => {
    const provider = new ProviderManager(config()).substratumProvider();
    await askOracle(new LLMClient({ ...provider, model: "m" }), SECRET).catch(() => {}); // the fake has no Oracle answer
    assert.equal(sent(substratum), 1);
  });
});

describe("subagents", () => {
  it("one started by a chat on Substratum is stopped when local is set", async () => {
    setPrivacy(home, "hybrid");
    const { service } = chat();
    await service.sendMessage("hello");
    const subagent = (service as any).subagentClient("review") as InstanceType<typeof LLMClient>;
    const before = substratum.requests.length;
    setPrivacy(home, "local");
    await assert.rejects(subagent.streamChat([{ role: "user", content: SECRET }]).next(), /Blocked/);
    assert.equal(substratum.requests.length, before);
  });
});

describe("the other ways out", () => {
  it("the Oracle is denied", async () => {
    setPrivacy(home, "local");
    const provider = new ProviderManager(config()).substratumProvider();
    await assert.rejects(askOracle(new LLMClient({ ...provider, model: "m" }), SECRET), /Blocked: privacy is "local"/);
    assert.deepEqual(substratum.requests, []);
  });

  it("the model list comes from Ollama", async () => {
    setPrivacy(home, "local");
    assert.equal((await listProviderModels(config())).type, "ollama");
    assert.deepEqual(substratum.requests, []);
  });

  it("inline completion moves to Ollama too", async () => {
    setPrivacy(home, "hybrid");
    const inline = new InlineCompletionProvider(config()) as any;
    inline.getContext = () => ({ prefix: SECRET, suffix: "", language: "ts" });
    const complete = () =>
      inline.provideInlineCompletionItems({}, {}, { triggerKind: 0 }, { onCancellationRequested() {}, isCancellationRequested: false });
    await complete();
    assert.equal(sent(substratum), 1);
    setPrivacy(home, "local");
    await complete(); // stopped, and the old client dropped
    assert.equal((await complete()).items[0].insertText, "done");
    assert.equal(sent(substratum), 1);
    assert.equal(sent(ollama), 1);
  });

  it("a repo cannot name an outside server as the user's Ollama", async () => {
    setPrivacy(home, "local");
    settings.ollamaUrl = "http://ollama.example.com";
    assert.equal(config().trustedOllamaUrl, ollama.url);

    // Said to the user, both when their own Ollama answers and when it is down.
    const { service, notices } = chat();
    await service.sendMessage(SECRET);
    assert.equal(sent(ollama), 1);
    assert.match(notices.join(), /not http:\/\/ollama\.example\.com, which only this workspace sets/);
    // A client that already used that server is stopped.
    const provider = (new ProviderManager(config()) as any).ollama(settings.ollamaUrl);
    await assert.rejects(new LLMClient({ ...provider, model: "m" }).fetchModels(), /Blocked: .*not the Ollama in your own settings/);
    ollama.stop();
    await assert.rejects(chat().service.sendMessage(SECRET), /ollama\.example\.com is ignored/);

    globalSettings.ollamaUrl = "http://my-other-mac:11434";
    settings.ollamaUrl = "http://my-other-mac:11434";
    assert.equal(config().trustedOllamaUrl, "http://my-other-mac:11434");
  });

  it("every client in the extension carries the guard", () => {
    const src = path.join(__dirname, "..");
    for (const file of fs.readdirSync(src).filter((f) => f.endsWith(".ts"))) {
      const text = fs.readFileSync(path.join(src, file), "utf-8");
      const built = text.split("new LLMClient(").slice(1);
      for (const call of built) assert.match(call.slice(0, call.indexOf("});")), /guard: provider\.guard/, file);
    }
  });
});
