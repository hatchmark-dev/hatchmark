import type { DashboardData, MetricInfo } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  BLOCK_SCHEMA,
  blockPayload,
  cssPaint,
  DEFAULT_THEME,
  gridItems,
  payloadDashboard,
  recordRanges,
} from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { usedGeographies } from "../../src/geo/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const LOOK = { palette: "bluebell" } as const;

const dashboards: [string, DashboardData][] = [
  ...GALLERY.filter((e) => e.component !== "restricted").map((e): [string, DashboardData] => [
    `${e.component}/${e.variant}`,
    e.data,
  ]),
  ["global-sales", GLOBAL_SALES as unknown as DashboardData],
];

const render = (data: DashboardData) =>
  gridItems(data.blocks, {
    data,
    theme: DEFAULT_THEME,
    paint: cssPaint,
    geographies: usedGeographies(data.blocks),
  });

const scrambled = (m: MetricInfo): MetricInfo => ({
  ...m,
  label: `Changed ${m.label}`,
  description: "Changed",
  format: { type: "percent", decimals: 3 },
  better: m.better === "down" ? "up" : "down",
});

const unescapeHtml = (s: string) =>
  s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");

const shownText = (inner: string) => {
  const spans = [...inner.matchAll(/<span ([^>]*)>(.*?)<\/span>/g)];
  if (spans.length === 0) return unescapeHtml(inner);
  return unescapeHtml(spans.find((m) => !/\bhidden\b/.test(m[1] ?? ""))?.[2] ?? "");
};

function shownHeading(html: string): { title: string; subtitle: string } {
  const head = /<header class="hm-card-head[^"]*">(.*?)<\/header>/s.exec(html)?.[1];
  if (head === undefined) {
    const kpi =
      /<div class="hm-kpi-label"[^>]*>(?:<button[^>]*><span class="hm-kpi-lt">)?(.*?)<\/(?:span|div)>/.exec(
        html,
      )?.[1];
    return { title: kpi === undefined ? "" : unescapeHtml(kpi), subtitle: "" };
  }
  return {
    title: shownText(/<h2[^>]*>(.*?)<\/h2>/s.exec(head)?.[1] ?? ""),
    subtitle: shownText(/<\/h2><p[^>]*>(.*?)<\/p>/s.exec(head)?.[1] ?? ""),
  };
}

describe.each(dashboards)("block payloads of %s", (_, data) => {
  const geographies = usedGeographies(data.blocks);

  it("carry the heading the block's card first shows", () => {
    const { layoutGroups: _, ...whole } = data;
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, LOOK, { geographies });
      const [alone] = render({ ...whole, blocks: [block] });
      expect(payload?.heading, block.id).toEqual(shownHeading(alone?.html ?? ""));
    }
  });

  it("carry every metric the block draws with", () => {
    const { layoutGroups: _, ...whole } = data;
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, LOOK, { geographies });
      const others = Object.fromEntries(
        Object.entries(data.metrics).map(([key, m]) => [
          key,
          payload && Object.hasOwn(payload.metrics, key) ? m : scrambled(m),
        ]),
      );
      const [alone] = render({ ...whole, blocks: [block] });
      const [changed] = render({ ...whole, metrics: others, blocks: [block] });
      expect(changed?.html, block.id).toBe(alone?.html);
    }
  });

  it("carry the heading the block's card shows on the dashboard page", () => {
    for (const item of render(data)) {
      const [id] = item.blocks;
      if (item.blocks.length !== 1 || id === undefined) continue;
      expect(blockPayload(data, id, LOOK, { geographies })?.heading, id).toEqual(
        shownHeading(item.html),
      );
    }
  });

  it("draw every block byte-identical to the block drawn alone from the whole dashboard", () => {
    const { layoutGroups: _, ...whole } = data;
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, LOOK, { geographies });
      if (payload === undefined) throw new Error(block.id);
      const [alone] = render({ ...whole, blocks: [block] });
      const [again] = render(payloadDashboard(payload));
      expect(again?.html, block.id).toBe(alone?.html);
    }
  });

  it("carry every range text drawing the block formats, and are deterministic", () => {
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, LOOK, { geographies });
      if (payload === undefined) throw new Error(block.id);
      expect(payload.schema).toBe(BLOCK_SCHEMA);
      expect(payload.dashboard).toBe(data.name);
      expect(payload.block).toBe(block);
      expect(Object.keys(payload.metrics).every((m) => data.metrics[m] !== undefined)).toBe(true);
      const { ranges } = recordRanges(() => render(payloadDashboard(payload)));
      expect(ranges, block.id).toEqual(payload.texts.ranges);
      expect(JSON.stringify(blockPayload(data, block.id, LOOK, { geographies }))).toBe(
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

  it("names metrics by the fields that reference them, not by matching text", () => {
    const kpi = data.blocks.find((b) => b.type === "kpi" && b.metric === "revenue");
    if (kpi === undefined) throw new Error("no revenue KPI");
    const titled = { ...data, blocks: [{ ...kpi, title: "orders" }] };
    expect(Object.keys(blockPayload(titled, kpi.id, LOOK)?.metrics ?? {})).toEqual(["revenue"]);
  });

  it("lists a block's metrics in dashboard order", () => {
    const order = Object.keys(data.metrics);
    for (const block of data.blocks) {
      const names = Object.keys(blockPayload(data, block.id, LOOK)?.metrics ?? {});
      expect(names, block.id).toEqual(order.filter((m) => names.includes(m)));
    }
  });
});
