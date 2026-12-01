import { describe, expect, it } from "vitest";
import { blockUrl } from "../src/url.js";

describe("blockUrl", () => {
  it("leave out filters whose value is undefined", () => {
    expect(
      blockUrl("/api/v1", "sales.revenue", {
        filters: { grain: undefined, channel: ["Web", "Retail"], region: "West" },
      }),
    ).toBe("/api/v1/dashboards/sales/blocks/revenue?channel=Web&channel=Retail&region=West");
    expect(blockUrl("/api/v1", "sales.revenue", { filters: { grain: undefined } })).toBe(
      "/api/v1/dashboards/sales/blocks/revenue",
    );
  });
});
