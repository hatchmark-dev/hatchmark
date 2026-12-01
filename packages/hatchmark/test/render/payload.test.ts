import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { DashboardData } from "../../src/compiler/dashboard-data.js";
import { usedGeographies } from "../../src/geo/index.js";
import {
  BLOCK_SCHEMA,
  blockPayload,
  cssPaint,
  DEFAULT_THEME,
  gridItems,
  payloadDashboard,
  recordRanges,
} from "../../src/render/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const LOOK = { palette: "bluebell" } as const;

const dashboards: [string, DashboardData][] = [
  ...GALLERY.map((e): [string, DashboardData] => [`${e.component}/${e.variant}`, e.data]),
  ["global-sales", GLOBAL_SALES as unknown as DashboardData],
];

const render = (data: DashboardData) =>
  gridItems(data.blocks, {
    data,
    theme: DEFAULT_THEME,
    paint: cssPaint,
    geographies: usedGeographies(data.blocks),
  });

describe.each(dashboards)("block payloads of %s", (_, data) => {
  const geographies = usedGeographies(data.blocks);

  it("draw every block byte-identical to the block drawn alone from the whole dashboard", () => {
    const { layoutGroups: _, ...whole } = data;
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, LOOK, geographies);
      if (payload === undefined) throw new Error(block.id);
      const [alone] = render({ ...whole, blocks: [block] });
      const [again] = render(payloadDashboard(payload));
      expect(again?.html, block.id).toBe(alone?.html);
    }
  });

  it("carry every range text drawing the block formats, and are deterministic", () => {
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, LOOK, geographies);
      if (payload === undefined) throw new Error(block.id);
      expect(payload.schema).toBe(BLOCK_SCHEMA);
      expect(payload.dashboard).toBe(data.name);
      expect(payload.block).toBe(block);
      expect(Object.keys(payload.metrics).every((m) => data.metrics[m] !== undefined)).toBe(true);
      const { ranges } = recordRanges(() => render(payloadDashboard(payload)));
      expect(ranges, block.id).toEqual(payload.texts.ranges);
      expect(JSON.stringify(blockPayload(data, block.id, LOOK, geographies))).toBe(
        JSON.stringify(payload),
      );
    }
  });
});

describe("blockPayload", () => {
  const data = GLOBAL_SALES as unknown as DashboardData;

  it("returns undefined for a block the dashboard does not have", () => {
    expect(blockPayload(data, "no_such_block", LOOK)).toBeUndefined();
  });

  it("names the filter state the data was computed for", () => {
    const payload = blockPayload(
      {
        ...data,
        periodFilter: { id: "period", label: "Period", options: [], selected: "last_90_days" },
        segmentFilter: { id: "segment", label: "Segment", options: [], selected: ["web"] },
        selectFilters: [{ id: "region", label: "Region", multiple: true, selected: ["West"] }],
      },
      data.blocks[0]?.id as string,
      LOOK,
    );
    expect(payload?.state).toEqual({
      period: "last_90_days",
      segments: ["web"],
      selects: { region: ["West"] },
    });
  });

  it("keeps only the metrics the block names", () => {
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, LOOK);
      const json = JSON.stringify(block);
      for (const name of Object.keys(payload?.metrics ?? {})) expect(json).toContain(`"${name}"`);
    }
  });
});
