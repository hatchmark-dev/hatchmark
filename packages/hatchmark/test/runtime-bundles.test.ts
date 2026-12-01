import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const BUNDLES = ["hatchmark.js", "hatchmark-periods.js", "hatchmark-freshness.js"];

describe.each(BUNDLES)("the browser runtime %s", (file) => {
  it("leaves out zod, which only the spec schemas need", () => {
    const code = readFileSync(new URL(`../assets/runtime/${file}`, import.meta.url), "utf8");
    expect(code).not.toMatch(/\bZodError\b|\b_zod\b/);
  });
});
