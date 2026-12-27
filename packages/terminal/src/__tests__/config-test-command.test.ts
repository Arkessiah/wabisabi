/**
 * `wabisabi config --test` run as a real process: the command once imported a
 * function that was not exported, which only shows up at runtime.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const CLI = join(import.meta.dir, "..", "index.ts");

let home: string;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "wabi-config-test-"));
  mkdirSync(join(home, ".wabisabi"));
  server = Bun.serve({
    port: 0,
    hostname: "localhost",
    fetch: (req) =>
      new URL(req.url).pathname === "/api/tags"
        ? Response.json({ models: [{ name: "qwen-test" }] })
        : new Response("no", { status: 503 }),
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function runConfigTest(substratumEnabled: boolean) {
  const url = `http://localhost:${server.port}`;
  writeFileSync(
    join(home, ".wabisabi", "config.jsonc"),
    JSON.stringify({
      providers: {
        substratum: { enabled: substratumEnabled, url },
        ollama: { mode: "local", nodes: [{ name: "local-node", url, priority: 1 }] },
      },
    }),
  );
  const proc = Bun.spawn([process.execPath, CLI, "config", "--test"], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

describe("wabisabi config --test", () => {
  it("lists the reachable node with its models and exits 0", async () => {
    const { out, err, code } = await runConfigTest(false);
    expect(err).not.toContain("TypeError");
    expect(out).toContain("local-node: connected");
    expect(out).toContain("qwen-test");
    expect(code).toBe(0);
  }, 20_000);

  it("exits 1 when an enabled endpoint is unreachable, and still tests the rest", async () => {
    const { out, code } = await runConfigTest(true);
    expect(out).toContain("Substratum: not reachable");
    expect(out).toContain("local-node: connected");
    expect(code).toBe(1);
  }, 20_000);
});
