import { describe, test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8"));

describe("version shown to the user", () => {
  // VS Code shows this title as the header of the extension's settings; it
  // cannot be computed, so it is kept in step with "version" by this test.
  test("the settings header carries the package version", () => {
    expect(pkg.contributes.configuration.title).toBe(`WabiSabi ${pkg.version}`);
  });
});
