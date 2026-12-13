import { describe, it, expect } from "bun:test";
import { parseDollarsToCents } from "../wizard/account-wizard.js";

describe("parseDollarsToCents", () => {
  it.each([
    ["5", 500],
    ["5.5", 550],
    ["5.50", 550],
    ["5,05", 505],
    ["$12", 1200],
    [" 1000 ", 100000],
  ])("%s → %i céntimos", (input, cents) => {
    expect(parseDollarsToCents(input)).toBe(cents);
  });

  it.each(["", "abc", "-5", "5.555", "1e3", "5.", "$"])("rechaza %p", (input) => {
    expect(parseDollarsToCents(input)).toBeNull();
  });
});
