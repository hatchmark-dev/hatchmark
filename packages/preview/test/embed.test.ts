import { expect, it, vi } from "vitest";

it("the embed registers county names for the API it serves", async () => {
  vi.resetModules();
  await import("../src/embed.js");
  const { matchRegion } = await import("../../hatchmark/src/geo/aliases.js");
  expect(matchRegion("us-counties", "06037")).toMatchObject({ kind: "matched", id: "06037" });
});
