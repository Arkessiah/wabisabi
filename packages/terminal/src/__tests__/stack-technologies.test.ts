import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { StackDetector, stackTechnologies } from "../context/detector.js";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("stackTechnologies", () => {
  it("joins the languages and frameworks the detector finds", async () => {
    dir = mkdtempSync(join(tmpdir(), "wabi-stack-"));
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { react: "19.0.0" } }));

    const techs = stackTechnologies(await new StackDetector(dir).detect());
    expect(techs).toContain("typescript");
    expect(techs).toContain("React");
  });

  it("does not report the unknown placeholder, nor fail without a stack", async () => {
    dir = mkdtempSync(join(tmpdir(), "wabi-stack-"));
    expect(stackTechnologies(await new StackDetector(dir).detect())).toEqual([]);
    expect(stackTechnologies(null)).toEqual([]);
  });
});
