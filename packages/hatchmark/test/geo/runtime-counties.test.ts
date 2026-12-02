import { US_COUNTIES } from "@hatchmark/render/geo/us-counties.js";
import { afterEach, describe, expect, it } from "vitest";
import { US_COUNTIES as STAND_IN } from "../../runtime/us-counties.js";

const scope = globalThis as { hatchmarkGeo?: Record<string, unknown> };

afterEach(() => {
  delete scope.hatchmarkGeo;
});

describe("the period engine's us-counties stand-in", () => {
  it("reads the regions of the boundaries the page loaded", () => {
    scope.hatchmarkGeo = { "us-counties": US_COUNTIES };
    expect(STAND_IN.regions).toBe(US_COUNTIES.regions);
  });

  it("fails loudly when the page loaded no county boundaries", () => {
    expect(() => STAND_IN.regions).toThrow("the us-counties boundaries are not loaded");
  });
});
