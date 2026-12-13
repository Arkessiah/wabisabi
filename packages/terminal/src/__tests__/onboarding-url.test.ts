import { describe, test, expect, afterEach, spyOn } from "bun:test";
import { configManager } from "../config/index.js";
import { resolveSubstratumUrl } from "../onboarding.js";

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

  test("keeps a self-hosted server from config instead of the public API", () => {
    delete process.env.SUBSTRATUM_URL;
    const spy = withConfiguredUrl("http://myserver.local:8080");
    expect(resolveSubstratumUrl()).toBe("http://myserver.local:8080");
    spy.mockRestore();
  });

  test("falls back to the public API", () => {
    delete process.env.SUBSTRATUM_URL;
    const spy = withConfiguredUrl("");
    expect(resolveSubstratumUrl()).toBe("https://api.substratum.dev");
    spy.mockRestore();
  });
});
