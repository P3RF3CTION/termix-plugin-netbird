import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import en from "../../locales/en.json";
import de from "../../locales/translated/de_DE.json";

function keys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keys(v, `${prefix}.${k}`));
}

describe("locales", () => {
  it("has translations only where Termix loads them", () => {
    expect(readdirSync("locales").sort()).toEqual(["en.json", "translated"]);
    for (const name of readdirSync("locales/translated")) {
      expect(name).toMatch(/^[a-z]{2}_[A-Z]{2}\.json$/);
    }
  });

  it("has every string in German", () => {
    expect(keys(de).sort()).toEqual(keys(en).sort());
  });
});
