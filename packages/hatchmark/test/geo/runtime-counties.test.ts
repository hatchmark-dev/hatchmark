import { readFileSync } from "node:fs";
import { US_COUNTIES } from "@hatchmark/render/geo/us-counties.js";
import { afterAll, describe, expect, it } from "vitest";
import { pageCountyRegions } from "../../runtime/us-counties.js";

const scope = globalThis as { hatchmarkGeo?: Record<string, unknown> };

afterAll(() => {
  delete scope.hatchmarkGeo;
});

describe("the period engine's county names", () => {
  it("fail loudly when the page loaded no county boundaries", () => {
    expect(() => pageCountyRegions()).toThrow("the us-counties boundaries are not loaded");
  });

  it("come from the boundaries the page loaded", () => {
    scope.hatchmarkGeo = { "us-counties": US_COUNTIES };
    expect(pageCountyRegions()).toBe(US_COUNTIES.regions);
  });

  it("are registered by the built period engine", () => {
    const engine = readFileSync(
      new URL("../../assets/runtime/hatchmark-periods.js", import.meta.url),
      "utf8",
    );
    expect(engine).toContain("the us-counties boundaries are not loaded");
  });
});
