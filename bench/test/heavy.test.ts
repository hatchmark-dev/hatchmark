import { describe, expect, it } from "vitest";
import { HEAVY } from "../src/heavy.ts";
import { evidence, evidenceHeavy } from "../src/targets/evidence.ts";
import { heavyLayout } from "../src/targets/metabase.ts";

describe("Evidence heavy page", () => {
  it("shares the light page's project, build and manifest", () => {
    expect(evidenceHeavy.manifest).toBe(evidence.manifest ?? evidence.name);
    expect(evidenceHeavy.setup).toBe(evidence.setup);
    expect(evidenceHeavy.artifact).toBe(evidence.artifact);
  });
});

describe("Metabase heavy layout", () => {
  it("gives every visual its own cell inside the 24-column grid", () => {
    const layout = heavyLayout();
    expect(layout).toHaveLength(HEAVY.length);
    for (const [, col, width] of layout) expect(col + width).toBeLessThanOrEqual(24);
    const overlaps = layout.flatMap(([ar, ac, aw, ah], i) =>
      layout
        .slice(i + 1)
        .filter(([br, bc, bw, bh]) => ar < br + bh && br < ar + ah && ac < bc + bw && bc < ac + aw)
        .map(() => i),
    );
    expect(overlaps).toEqual([]);
  });
});
