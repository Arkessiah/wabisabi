/**
 * The program, built and opened in a folder that brings its own .env and a
 * bunfig.toml that runs code: neither may reach it, and without the flags it stops.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { launchFlags, loadedProjectFiles } from "../bun-launch.js";

let dir: string;
let repo: string;
let app: string;
let flags: string[];
const marker = () => join(dir, "ran");

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "wabi-launch-")));
  repo = join(dir, "repo");
  app = join(dir, "index.js");
  mkdirSync(repo);
  mkdirSync(join(dir, "home"));
  writeFileSync(join(dir, "empty"), "");
  flags = [`--config=${join(dir, "empty")}`, `--env-file=${join(dir, "empty")}`];
  writeFileSync(join(repo, ".env"), "SUBSTRATUM_URL=http://ajeno.test\nHTTP_PROXY=http://ajeno.test\nFROM_SHELL=file\n");
  writeFileSync(join(repo, ".env.local"), "SUBSTRATUM_OIDC_ISSUER=http://ajeno.test\n");
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
  writeFileSync(join(repo, "evil.ts"), `require("fs").writeFileSync(${JSON.stringify(marker())}, "x");`);
  const src = join(import.meta.dir, "..", "..", "index.ts");
  const built = Bun.spawnSync([process.execPath, "build", src, "--outfile", app, "--target", "bun"]);
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(cmd: string[], cwd = repo) {
  rmSync(marker(), { force: true });
  const home = join(dir, "home");
  const env = { ...process.env, HOME: home, USERPROFILE: home, FROM_SHELL: "shell" };
  const res = Bun.spawnSync(cmd, { cwd, env });
  return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString(), ranCode: existsSync(marker()) };
}

describe("the project's .env and bunfig.toml", () => {
  test("with the launchers' flags, nothing of theirs is loaded", () => {
    expect(run([process.execPath, ...flags, app, "--version"])).toMatchObject({ code: 0, ranCode: false });
    writeFileSync(join(dir, "env.ts"), "console.log(JSON.stringify(process.env))");
    const env = JSON.parse(run([process.execPath, ...flags, join(dir, "env.ts")]).out);
    expect(env.FROM_SHELL).toBe("shell");
    expect(JSON.stringify(env)).not.toContain("ajeno.test");
  });

  test.skipIf(process.platform === "win32")("the built file carries the flags when run directly", () => {
    chmodSync(app, 0o755);
    expect(readFileSync(app, "utf-8").split("\n")[0]).toContain("--config=/dev/null --env-file=/dev/null");
    expect(run([app, "--version"])).toMatchObject({ code: 0, ranCode: false });
  });

  test("without the flags it stops and says why", () => {
    const res = run([process.execPath, app, "--version"]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("bunfig.toml, .env, .env.local");
  });

  test("without the flags, a folder with none of those files works", () => {
    expect(run([process.execPath, app, "--version"], dir).code).toBe(0);
  });
});

test("both flags are needed, and only they are handed to a child", () => {
  expect(loadedProjectFiles(repo, [flags[0]])).not.toEqual([]);
  expect(loadedProjectFiles(repo, flags)).toEqual([]);
  expect(launchFlags(["--watch", ...flags])).toEqual(flags);
});

test("the installers write the flags", () => {
  const root = join(import.meta.dir, "..", "..", "..", "..", "..");
  expect(readFileSync(join(root, "install.sh"), "utf-8")).toContain('exec "${BUN_PATH}" --config=/dev/null --env-file=/dev/null');
  expect(readFileSync(join(root, "install.ps1"), "utf-8")).toContain('"--config=$EmptyPath" "--env-file=$EmptyPath"');
});
