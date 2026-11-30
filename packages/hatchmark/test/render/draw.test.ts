import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { BarData, DashboardData, LineData } from "../../src/compiler/dashboard-data.js";
import {
  blockDrawList,
  type ChartDrawList,
  chartRuntimeData,
  colorValue,
  cssPaint,
  DEFAULT_THEME,
  type DrawItem,
  dashboardDrawList,
  parseMarkup,
  renderChartSvg,
} from "../../src/render/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const WIDTH = 329;

interface Placed {
  name: string;
  x: number;
  y: number;
  text?: string;
  fill?: string;
  stroke?: string;
}

function flatten(items: DrawItem[], dx = 0, dy = 0, out: Placed[] = []): Placed[] {
  const color = (key: string) => colorValue(DEFAULT_THEME, "dark", key as never);
  for (const item of items) {
    if (item.type === "group") {
      flatten(item.items, dx + (item.x ?? 0), dy + (item.y ?? 0), out);
      continue;
    }
    const at =
      item.type === "text" || item.type === "rect"
        ? [item.x, item.y]
        : item.type === "line"
          ? [item.x1, item.y1]
          : item.type === "circle"
            ? [item.cx, item.cy]
            : [0, 0];
    out.push({
      name: item.type,
      x: Math.round(((at[0] as number) + dx) * 10) / 10,
      y: Math.round(((at[1] as number) + dy) * 10) / 10,
      ...(item.type === "text" ? { text: item.text } : {}),
      ...(typeof item.fill === "string" && item.type !== "path" ? { fill: color(item.fill) } : {}),
      ...(item.stroke ? { stroke: color(item.stroke) } : {}),
    });
  }
  return out;
}

function fromSvg(svg: string): Placed[] {
  const root = parseMarkup(svg);
  const out: Placed[] = [];
  const walk = (node: ReturnType<typeof parseMarkup>, dx: number, dy: number) => {
    for (const child of node.children) {
      if (typeof child === "string" || child.name === "defs") continue;
      const a = child.attrs;
      if (child.name === "svg") {
        walk(child, dx, dy);
        continue;
      }
      if (child.name === "g") {
        const move = /translate\(([-\d.]+)[ ,]+([-\d.]+)\)/.exec(a.transform ?? "");
        walk(child, dx + Number(move?.[1] ?? 0), dy + Number(move?.[2] ?? 0));
        continue;
      }
      const x = Number(a.x ?? a.x1 ?? a.cx ?? 0);
      const y = Number(a.y ?? a.y1 ?? a.cy ?? 0);
      const text =
        child.name === "text"
          ? child.children.filter((c) => typeof c === "string").join("")
          : undefined;
      out.push({
        name: child.name === "polyline" ? "path" : child.name,
        x: child.name === "path" || child.name === "polyline" ? 0 : Math.round((x + dx) * 10) / 10,
        y: child.name === "path" || child.name === "polyline" ? 0 : Math.round((y + dy) * 10) / 10,
        ...(text === undefined ? {} : { text }),
        ...(a.fill?.startsWith("#") && child.name !== "path" ? { fill: a.fill } : {}),
        ...(a.stroke?.startsWith("#") ? { stroke: a.stroke } : {}),
      });
    }
  };
  walk(root, 0, 0);
  return out.slice(1);
}

const charts = GALLERY.flatMap((entry) =>
  (entry.data.blocks as DashboardData["blocks"])
    .filter(
      (b): b is LineData | BarData =>
        b.type === "line" || b.type === "area" || (b.type === "bar" && !("slices" in b)),
    )
    .map((block) => ({ name: entry.variant, block, data: entry.data })),
);

describe("draw lists", () => {
  it("covers the gallery's line, area and bar charts", () => {
    expect(charts.length).toBeGreaterThan(40);
  });

  for (const { name, block, data } of charts) {
    it(`${name}/${block.id} draws what the web chart draws`, () => {
      const list = blockDrawList(block, data, { width: WIDTH }) as ChartDrawList;
      const svg = renderChartSvg(block, data, { width: WIDTH, device: "phone", mode: "dark" });
      expect(flatten(list.items)).toEqual(fromSvg(svg));
      expect(`${list.width}x${list.height}`).toBe(
        /width="([\d.]+)" height="([\d.]+)"/.exec(svg)?.slice(1).join("x"),
      );
      if (list.regions) {
        const headers = JSON.parse(JSON.stringify(list.data?.categories));
        expect(list.regions.map((r) => r.index)).toEqual(headers.map((_: string, i: number) => i));
        for (const region of list.regions) {
          const [x, y, w, h] = region.rect;
          expect(w).toBeGreaterThanOrEqual(0);
          expect(h).toBeGreaterThanOrEqual(0);
          expect(region.anchor[0]).toBeGreaterThanOrEqual(x - 1e-6);
          expect(y).toBeGreaterThanOrEqual(0);
          expect(region.label).not.toBe("");
        }
      }
    });
  }

  it("carries the web tooltip text for every bucket", () => {
    const data = GLOBAL_SALES as unknown as DashboardData;
    const line = data.blocks.find((b) => b.type === "line") as LineData;
    const runtime = chartRuntimeData(line, { data, theme: DEFAULT_THEME, paint: cssPaint });
    for (const width of [WIDTH, 656]) {
      const list = blockDrawList(line, data, { width, device: "desktop" }) as ChartDrawList;
      expect(list.regions?.length).toBe(runtime.headers.length);
      list.regions?.forEach((region, i) => {
        if (region.tooltip) {
          expect(region.tooltip.title).toBe(runtime.headers[i]);
          const shown = region.tooltip.rows.flatMap((r) => (r.kind === "value" ? [r.value] : []));
          expect(shown.sort()).toEqual(runtime.series.map((s) => s.text[i]).sort());
        } else {
          expect(region.set?.rh).toBe((runtime.heads ?? runtime.headers)[i]);
          runtime.series.forEach((s, k) => {
            expect(region.set?.[`rv-${k}`]).toBe(s.short[i]);
          });
        }
      });
    }
  });

  it("lays a dashboard out with one palette per mode", () => {
    const doc = dashboardDrawList(GLOBAL_SALES as unknown as DashboardData, { width: WIDTH });
    expect(doc.version).toBe(1);
    expect(doc.blocks.map((b) => b.list?.type)).toEqual([
      "kpi",
      "kpi",
      "kpi",
      "kpi",
      "line",
      "bar",
      "table",
    ]);
    for (const block of doc.blocks) {
      const keys = JSON.stringify(block).match(/"(?:fill|stroke|color)":"([^"]+)"/g) ?? [];
      for (const key of keys) {
        const name = key.split(":")[1]?.replaceAll('"', "") as string;
        expect(doc.palette.light.colors[name], name).toMatch(/^#[0-9a-f]{6}$/i);
        expect(doc.palette.dark.colors[name], name).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
    const kpi = doc.blocks[0]?.list as ChartDrawList;
    expect(kpi.width).toBe(Math.floor((WIDTH - DEFAULT_THEME.density.gap) / 2));
    expect(
      kpi.items.filter((i) => i.type === "text").map((i) => (i as { text: string }).text)[0],
    ).toBe("Revenue");
    const table = doc.blocks[6]?.list;
    expect(table?.type).toBe("table");
    if (table?.type === "table") {
      for (const row of table.rows) expect(row.cells.length).toBe(table.columns.length);
    }
  });
});
