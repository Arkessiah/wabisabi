import { describe, test, expect, afterEach, spyOn } from "bun:test";
import { configManager } from "../config/index.js";
import { askSubstratumUrl, resolveSubstratumUrl } from "../onboarding.js";

const saved = process.env.SUBSTRATUM_URL;

function withConfiguredUrl(url: string) {
  const providers = configManager.getProviders();
  return spyOn(configManager, "getProviders").mockReturnValue({
    ...providers,
    substratum: { ...providers.substratum, url },
  });
}

afterEach(() => {
  if (saved === undefined) delete process.env.SUBSTRATUM_URL;
  else process.env.SUBSTRATUM_URL = saved;
});

describe("resolveSubstratumUrl", () => {
  test("env wins over the configured server", () => {
    process.env.SUBSTRATUM_URL = "http://localhost:8080/";
    const spy = withConfiguredUrl("http://other.example:9000");
    expect(resolveSubstratumUrl()).toBe("http://localhost:8080");
    spy.mockRestore();
  });

  test("keeps a self-hosted server from config", () => {
    delete process.env.SUBSTRATUM_URL;
    const spy = withConfiguredUrl("http://myserver.local:8080");
    expect(resolveSubstratumUrl()).toBe("http://myserver.local:8080");
    spy.mockRestore();
  });

  test("is empty when nothing is set: there is no default server", () => {
    delete process.env.SUBSTRATUM_URL;
    const spy = withConfiguredUrl("");
    expect(resolveSubstratumUrl()).toBe("");
    spy.mockRestore();
  });
});

describe("askSubstratumUrl", () => {
  test("asks only when no server is set, and takes only an address", async () => {
    delete process.env.SUBSTRATUM_URL;
    const answer = (text: string) => askSubstratumUrl(async () => text);
    let spy = withConfiguredUrl("http://myserver.local:8080");
    expect(await answer("http://other.example")).toBe("http://myserver.local:8080");
    spy.mockRestore();
    spy = withConfiguredUrl("");
    expect(await answer(" https://mine.example/ ")).toBe("https://mine.example");
    for (const bad of ["", "mine.example", "https://api.substratum.dev"]) expect(await answer(bad)).toBe("");
    spy.mockRestore();
  });
});
