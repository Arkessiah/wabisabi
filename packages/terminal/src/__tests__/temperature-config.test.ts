/**
 * Temperature in the CLI config: 0.7 by default, what the wizard accepts, and
 * the guide that explains each range.
 */
import { describe, it, expect } from "bun:test";
import { DEFAULT_TEMPERATURE, GlobalConfigSchema, TEMPERATURE_GUIDE } from "../config/schema.js";
import { parseTemperature } from "../wizard/config-wizard.js";

describe("temperature", () => {
  it("defaults to 0.7 in a config that never set it", () => {
    expect(DEFAULT_TEMPERATURE).toBe(0.7);
    expect(GlobalConfigSchema.parse({}).temperature).toBe(0.7);
  });

  it("the schema refuses a value out of 0–2", () => {
    expect(GlobalConfigSchema.safeParse({ temperature: 2.5 }).success).toBe(false);
  });

  it("the wizard accepts 0–2, a comma as decimal point, and nothing else", () => {
    expect(parseTemperature("0")).toBe(0);
    expect(parseTemperature("0,3")).toBe(0.3);
    expect(parseTemperature(" 1.5 ")).toBe(1.5);
    expect(parseTemperature("")).toBeNull();
    expect(parseTemperature("2.1")).toBeNull();
    expect(parseTemperature("hot")).toBeNull();
  });

  it("the guide covers 0 to 2 and says what goes wrong at each end", () => {
    expect(TEMPERATURE_GUIDE.map((g) => g.range)).toEqual(["0 – 0.3", "0.4 – 0.8", "0.9 – 2"]);
    expect(TEMPERATURE_GUIDE[0].text).toMatch(/repeat/);
    expect(TEMPERATURE_GUIDE[2].text).toMatch(/Not recommended/);
  });
});
