import type {
  BarData,
  DashboardData,
  KpiData,
  LineData,
  MetricInfo,
  TableData,
  TextData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import {
  blockDrawList,
  type ChartDrawList,
  chartRuntimeData,
  colorValue,
  cssPaint,
  DEFAULT_THEME,
  type DrawItem,
  dashboardDrawList,
  drawNav,
  renderChartSvg,
  renderKpi,
  renderTable,
  type TableDrawList,
  type TextDrawList,
} from "@hatchmark/render/index.js";
import { KPI_SPARK_COLUMN } from "@hatchmark/render/kpi.js";
import { textWidth } from "@hatchmark/render/measure.js";
import { REPORT_TYPE, readTitle, renderText } from "@hatchmark/render/text.js";
import { describe, expect, it } from "vitest";
import { dashboard, kpi } from "../../gallery/fixtures.js";
import { GALLERY } from "../../gallery/variants.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const WIDTH = 329;
const MODE = "dark";

interface El {
  tag: string;
  attrs: Map<string, string>;
  kids: (El | string)[];
}

const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "wbr", "col"]);

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function parseXml(src: string): El {
  const doc: El = { tag: "#doc", attrs: new Map(), kids: [] };
  const open = [doc];
  let i = 0;
  const isSpace = (c: string | undefined) => c === " " || c === "\n" || c === "\t" || c === "\r";
  while (i < src.length) {
    const top = open[open.length - 1] as El;
    if (src.startsWith("<!--", i)) {
      i = src.indexOf("-->", i) + 3;
    } else if (src.startsWith("</", i)) {
      const end = src.indexOf(">", i);
      const tag = src.slice(i + 2, end).trim();
      const at = open.map((e) => e.tag).lastIndexOf(tag);
      if (at > 0) open.length = at;
      i = end + 1;
    } else if (src[i] === "<") {
      let j = i + 1;
      while (j < src.length && !isSpace(src[j]) && src[j] !== ">" && src[j] !== "/") j++;
      const el: El = { tag: src.slice(i + 1, j), attrs: new Map(), kids: [] };
      let selfClosing = false;
      for (;;) {
        while (isSpace(src[j])) j++;
        if (src[j] === ">") {
          j++;
          break;
        }
        if (src.startsWith("/>", j)) {
          selfClosing = true;
          j += 2;
          break;
        }
        let k = j;
        while (src[k] !== "=" && src[k] !== ">" && !isSpace(src[k]) && !src.startsWith("/>", k))
          k++;
        const name = src.slice(j, k);
        if (src[k] === "=") {
          const quote = src[k + 1] as string;
          const close = src.indexOf(quote, k + 2);
          el.attrs.set(name, decodeEntities(src.slice(k + 2, close)));
          j = close + 1;
        } else {
          el.attrs.set(name, "");
          j = k;
        }
      }
      top.kids.push(el);
      i = j;
      if (el.tag === "script" || el.tag === "style") {
        const close = src.indexOf(`</${el.tag}`, i);
        el.kids.push(src.slice(i, close));
        i = src.indexOf(">", close) + 1;
      } else if (!selfClosing && !VOID.has(el.tag)) open.push(el);
    } else {
      const next = src.indexOf("<", i);
      const end = next === -1 ? src.length : next;
      top.kids.push(decodeEntities(src.slice(i, end)));
      i = end;
    }
  }
  return doc;
}

const children = (el: El) => el.kids.filter((k): k is El => typeof k !== "string");
const hasClass = (el: El, name: string) =>
  (el.attrs.get("class") ?? "").split(/\s+/).includes(name);

function first(el: El, test: (e: El) => boolean): El | undefined {
  for (const kid of children(el)) {
    if (test(kid)) return kid;
    const found = first(kid, test);
    if (found) return found;
  }
  return undefined;
}

function all(el: El, test: (e: El) => boolean, out: El[] = []): El[] {
  for (const kid of children(el)) {
    if (test(kid)) out.push(kid);
    else all(kid, test, out);
  }
  return out;
}

function words(el: El | string, skip: (e: El) => boolean = () => false): string {
  if (typeof el === "string") return el;
  if (skip(el)) return "";
  return el.kids.map((k) => words(k, skip)).join("");
}

const hex = (key: string) => colorValue(DEFAULT_THEME, MODE, key as never);

function pathTokens(d: string): string {
  return (d.match(/[A-Za-z]|-?[\d.]+(?:e-?\d+)?/g) ?? [])
    .map((t) => (/[A-Za-z]/.test(t) ? t : String(Number(t))))
    .join(" ");
}

function pointsPath(points: string): string {
  const pairs = points.trim().split(/\s+/);
  return pathTokens(pairs.map((p, n) => `${n === 0 ? "M" : "L"}${p}`).join(""));
}

interface Leaf {
  type: string;
  at: [number, number];
  hidden: boolean;
  alpha: number;
  geometry: Record<string, unknown>;
  paint: Record<string, unknown>;
}

interface Inherited {
  dx: number;
  dy: number;
  hidden: boolean;
  alpha: number;
  fill?: string | undefined;
  stroke?: string | undefined;
  size?: string | undefined;
  weight?: string | undefined;
  anchor?: string | undefined;
}

function svgPaint(el: El, inherited: Inherited, type: string): Record<string, unknown> {
  const a = el.attrs;
  const fill = a.get("fill") ?? inherited.fill;
  const stroke = a.get("stroke") ?? inherited.stroke;
  const width = a.get("stroke-width");
  return {
    fill:
      fill === undefined
        ? type === "line"
          ? undefined
          : hex("text")
        : fill === "none"
          ? undefined
          : fill,
    stroke,
    strokeWidth: width !== undefined ? Number(width) : stroke ? 1 : undefined,
    dash: a
      .get("stroke-dasharray")
      ?.split(/[\s,]+/)
      .map(Number),
    cap: a.get("stroke-linecap"),
    join: a.get("stroke-linejoin"),
    opacity: a.has("opacity") ? Number(a.get("opacity")) : undefined,
    fillOpacity: a.has("fill-opacity") ? Number(a.get("fill-opacity")) : undefined,
    clip: a.get("clip-path"),
  };
}

function svgLeaves(el: El, inherited: Inherited, out: Leaf[] = []): Leaf[] {
  for (const kid of children(el)) {
    const a = kid.attrs;
    if (kid.tag === "defs" || kid.tag === "title" || kid.tag === "desc") continue;
    const hidden = inherited.hidden || a.get("visibility") === "hidden";
    if (kid.tag === "g") {
      const move = /translate\(\s*([-\d.]+)[\s,]+([-\d.]+)\s*\)/.exec(a.get("transform") ?? "");
      svgLeaves(
        kid,
        {
          dx: inherited.dx + Number(move?.[1] ?? 0),
          dy: inherited.dy + Number(move?.[2] ?? 0),
          hidden,
          alpha: inherited.alpha * Number(a.get("opacity") ?? 1),
          fill: a.get("fill") ?? inherited.fill,
          stroke: a.get("stroke") ?? inherited.stroke,
          size: a.get("font-size") ?? inherited.size,
          weight: a.get("font-weight") ?? inherited.weight,
          anchor: a.get("text-anchor") ?? inherited.anchor,
        },
        out,
      );
      continue;
    }
    const n = (name: string) => Number(a.get(name) ?? 0);
    let type = kid.tag;
    let geometry: Record<string, unknown>;
    if (kid.tag === "path") geometry = { d: pathTokens(a.get("d") ?? "") };
    else if (kid.tag === "polyline") {
      type = "path";
      geometry = { d: pointsPath(a.get("points") ?? "") };
    } else if (kid.tag === "rect") {
      geometry = {
        x: n("x"),
        y: n("y"),
        width: n("width"),
        height: n("height"),
        rx: a.has("rx") ? n("rx") : undefined,
      };
    } else if (kid.tag === "line")
      geometry = { x1: n("x1"), y1: n("y1"), x2: n("x2"), y2: n("y2") };
    else if (kid.tag === "circle") geometry = { cx: n("cx"), cy: n("cy"), r: n("r") };
    else if (kid.tag === "text") {
      const title = children(kid).find((t) => t.tag === "title");
      geometry = {
        x: n("x"),
        y: n("y"),
        text: words(kid, (e) => e.tag === "title"),
        title: title ? words(title) : undefined,
        size: Number(a.get("font-size") ?? inherited.size ?? 13),
        weight: Number(a.get("font-weight") ?? inherited.weight ?? 400),
        anchor: a.get("text-anchor") ?? inherited.anchor ?? "start",
      };
    } else throw new Error(`unexpected <${kid.tag}> in chart svg`);
    out.push({
      type,
      at: [inherited.dx, inherited.dy],
      hidden,
      alpha: inherited.alpha,
      geometry,
      paint: svgPaint(kid, inherited, type),
    });
  }
  return out;
}

const ROOT: Inherited = { dx: 0, dy: 0, hidden: false, alpha: 1 };

function listLeaves(
  items: DrawItem[],
  dx = 0,
  dy = 0,
  hidden = false,
  alpha = 1,
  out: Leaf[] = [],
): Leaf[] {
  for (const item of items) {
    if (item.type === "group") {
      listLeaves(
        item.items,
        dx + (item.x ?? 0),
        dy + (item.y ?? 0),
        hidden || Boolean(item.hidden),
        alpha * (item.opacity ?? 1),
        out,
      );
      continue;
    }
    const {
      type,
      fill,
      stroke,
      strokeWidth,
      dash,
      cap,
      join,
      opacity,
      fillOpacity,
      clip,
      key: _key,
      ...geometry
    } = item;
    const { tracking: _tracking, ...shape } = geometry as Record<string, unknown>;
    if (type === "path") shape.d = pathTokens(shape.d as string);
    out.push({
      type,
      at: [dx, dy],
      hidden,
      alpha,
      geometry: {
        ...(type === "rect" ? { rx: undefined } : {}),
        ...(type === "text" ? { title: undefined } : {}),
        ...shape,
      },
      paint: {
        fill:
          fill === undefined
            ? undefined
            : typeof fill === "string"
              ? hex(fill)
              : `url(#${fill.pattern})`,
        stroke: stroke === undefined ? undefined : hex(stroke),
        strokeWidth,
        dash,
        cap,
        join,
        opacity: opacity === "partialRegion" ? DEFAULT_THEME.partial.regionOpacity[MODE] : opacity,
        fillOpacity,
        clip: clip === undefined ? undefined : `url(#${clip})`,
      },
    });
  }
  return out;
}

const DRAWN = GALLERY.filter((entry) => entry.component !== "restricted");

const charts = DRAWN.flatMap((entry) =>
  (entry.data.blocks as DashboardData["blocks"])
    .filter(
      (b): b is LineData | BarData =>
        b.type === "line" || b.type === "area" || (b.type === "bar" && !("slices" in b)),
    )
    .map((block) => ({ name: entry.variant, block, data: entry.data })),
);

const blocksOf = <T extends DashboardData["blocks"][number]>(type: T["type"]) =>
  DRAWN.flatMap((entry) =>
    (entry.data.blocks as DashboardData["blocks"])
      .filter((b): b is T => b.type === type)
      .map((block) => ({ name: entry.variant, block, data: entry.data })),
  );

const gallery = (variant: string) =>
  GALLERY.find((e) => e.variant === variant)?.data as DashboardData;
const squash = (text: string) => text.replace(/\s+/g, "");

describe("draw lists", () => {
  it("covers the gallery's line, area and bar charts", () => {
    expect(charts.length).toBeGreaterThan(40);
  });

  for (const { name, block, data } of charts) {
    it(`${name}/${block.id} draws every primitive the web chart draws`, () => {
      const list = blockDrawList(block, data, { width: WIDTH }) as ChartDrawList;
      const markup = renderChartSvg(block, data, { width: WIDTH, device: "phone", mode: MODE });
      const svg = first(parseXml(markup), (e) => e.tag === "svg") as El;
      const background = children(svg).find(
        (e) =>
          e.tag === "rect" &&
          !e.attrs.has("x") &&
          !e.attrs.has("y") &&
          e.attrs.get("width") === svg.attrs.get("width") &&
          e.attrs.get("height") === svg.attrs.get("height") &&
          e.attrs.get("fill") === hex("card"),
      );
      expect(background).toBeDefined();
      svg.kids = svg.kids.filter((k) => k !== background);
      expect(listLeaves(list.items)).toEqual(svgLeaves(svg, ROOT));
      expect([list.width, list.height]).toEqual([
        Number(svg.attrs.get("width")),
        Number(svg.attrs.get("height")),
      ]);
      const defs = children(svg)
        .filter((e) => e.tag === "defs")
        .flatMap(children);
      const patterns = Object.fromEntries(
        defs
          .filter((e) => e.tag === "pattern")
          .map((p) => [
            p.attrs.get("id"),
            {
              box: ["x", "y", "width", "height"].map((k) => Number(p.attrs.get(k) ?? 0)),
              leaves: svgLeaves(p, ROOT),
            },
          ]),
      );
      expect(
        Object.fromEntries(
          Object.entries(list.patterns ?? {}).map(([id, p]) => [
            id,
            { box: [p.x, p.y, p.width, p.height], leaves: listLeaves(p.items) },
          ]),
        ),
      ).toEqual(patterns);
      const clips = Object.fromEntries(
        defs
          .filter((e) => e.tag === "clipPath")
          .map((c) => [
            c.attrs.get("id"),
            children(c).map((r) =>
              ["x", "y", "width", "height"].map((k) => Number(r.attrs.get(k) ?? 0)),
            ),
          ]),
      );
      expect(list.clips ?? {}).toEqual(clips);
      if (list.regions) {
        expect(list.regions.map((r) => r.index)).toEqual(list.data?.categories.map((_, i) => i));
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

  it("plots shares, not amounts, on a 100% chart", () => {
    const data = gallery("area-percent");
    const block = data.blocks[0] as LineData;
    const list = blockDrawList(block, data, { width: WIDTH }) as ChartDrawList;
    const [d0, d1] = list.data?.domain ?? [];
    for (const [k, series] of (list.data?.series ?? []).entries()) {
      expect(series.values).toEqual(block.series[k]?.share);
      for (const v of series.values) {
        if (v === null) continue;
        expect(v).toBeGreaterThanOrEqual(d0 as number);
        expect(v).toBeLessThanOrEqual(d1 as number);
      }
      expect(series.text).toEqual(
        chartRuntimeData(block, { data, theme: DEFAULT_THEME, paint: cssPaint }).series[k]?.text,
      );
    }
  });

  const kpis = blocksOf<KpiData>("kpi");

  it("covers KPIs with and without a target", () => {
    expect(kpis.filter((k) => k.block.target === undefined).length).toBeGreaterThan(20);
    expect(kpis.filter((k) => k.block.target !== undefined).length).toBeGreaterThan(5);
  });

  for (const { name, block, data } of kpis) {
    it(`${name}/${block.id} shows what the web KPI shows`, () => {
      const list = blockDrawList(block, data, { width: 358 }) as ChartDrawList | undefined;
      const tile = first(
        parseXml(
          renderKpi(readTitle(block, { data }), { data, theme: DEFAULT_THEME, paint: cssPaint }),
        ),
        (e) => hasClass(e, "hm-kpi"),
      ) as El;
      const goalRight = (list?.items ?? []).some((i) => i.type === "text" && i.anchor === "end");
      const hidden = (e: El) =>
        ["hm-sr", "hm-kt-sep", "hm-kt-p", goalRight ? "hm-kt-g" : "hm-kt-gm"].some((c) =>
          hasClass(e, c),
        );
      const shown = (cls: string) => {
        const part = first(tile, (e) => hasClass(e, cls));
        return part ? words(part, hidden) : "";
      };
      const note = first(tile, (e) => hasClass(e, "hm-kpi-note-m"));
      const items = list?.items ?? [];
      const texts = items.flatMap((i, k) => {
        if (i.type !== "text") return [];
        const before = items[k - 1];
        const sameTitle =
          i.title !== undefined && before?.type === "text" && before.title === i.title;
        return sameTitle ? [] : [i.title ?? i.text];
      });
      const expected = [
        shown("hm-kpi-label"),
        shown("hm-kpi-value"),
        shown("hm-delta"),
        note
          ? children(note)
              .map((segment) => words(segment))
              .join("·")
          : "",
        shown("hm-kt"),
      ];
      expect(squash(texts.join(""))).toBe(squash(expected.join("")));
      const spark = first(tile, (e) => e.tag === "svg" && hasClass(e, "hm-spark"));
      const paths = (list?.items ?? []).filter((i) => i.type === "path");
      expect(paths.length).toBe(spark ? children(spark).filter((e) => e.tag === "path").length : 0);
      if (spark) {
        const web = children(spark)
          .filter((e) => e.tag === "path")
          .map((p) => pathTokens(p.attrs.get("d") ?? "").replace(/[-\d.]+/g, "n"));
        expect(
          paths.map((p) => pathTokens((p as { d: string }).d).replace(/[-\d.]+/g, "n")),
        ).toEqual(web);
      }
    });
  }

  const tables = blocksOf<TableData>("table");

  it("covers the gallery's tables", () => {
    expect(tables.length).toBeGreaterThan(10);
  });

  for (const { name, block, data } of tables) {
    it(`${name}/${block.id} shows every cell the web table shows`, () => {
      const list = blockDrawList(block, data, { width: WIDTH }) as TableDrawList;
      const doc = parseXml(renderTable(block, { data, theme: DEFAULT_THEME, paint: cssPaint }));
      const hidden = (e: El) =>
        e.tag === "svg" ||
        ["hm-sr", "hm-win-tip", "hm-winw", "hm-win-print", "hm-track"].some((c) => hasClass(e, c));
      const head = first(doc, (e) => e.tag === "thead");
      expect(list.columns.map((c) => squash(c.label))).toEqual(
        head
          ? all(head, (e) => e.tag === "th").map((th) =>
              squash(words(th, (e) => hidden(e) || hasClass(e, "hm-msub"))),
            )
          : [],
      );
      const rows = ["tbody", "tfoot"].flatMap((section) => {
        const body = first(doc, (e) => e.tag === section);
        return body
          ? all(body, (e) => e.tag === "tr").filter((tr) => !tr.attrs.has("data-hm-solo"))
          : [];
      });
      expect(
        list.rows.map((r) => r.cells.map((c) => squash(c.text + (c.sub ?? ""))).join("|")),
      ).toEqual(
        rows.map((tr) => {
          const cells = children(tr).filter((c) => c.tag === "td" || c.tag === "th");
          const span = Number(cells[0]?.attrs.get("colspan") ?? 1);
          const texts = cells.map((c) => squash(words(c, hidden)));
          return [texts[0], ...Array.from({ length: span - 1 }, () => ""), ...texts.slice(1)].join(
            "|",
          );
        }),
      );
      for (const row of list.rows) expect(row.cells.length).toBe(list.columns.length);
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
    expect(
      doc.blocks.map((b) => [b.status, b.blockType, b.status === "drawn" ? b.list.type : b.reason]),
    ).toEqual([
      ["drawn", "kpi", "kpi"],
      ["drawn", "kpi", "kpi"],
      ["drawn", "kpi", "kpi"],
      ["drawn", "kpi", "kpi"],
      ["drawn", "line", "line"],
      ["drawn", "bar", "bar"],
      ["drawn", "table", "table"],
    ]);
    for (const block of doc.blocks) {
      const keys = JSON.stringify(block).match(/"(?:fill|stroke|color)":"([^"]+)"/g) ?? [];
      for (const key of keys) {
        const name = key.split(":")[1]?.replaceAll('"', "") as string;
        expect(doc.palette.light.colors[name], name).toMatch(/^#[0-9a-f]{6}$/i);
        expect(doc.palette.dark.colors[name], name).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
    const kpi = doc.blocks[0];
    expect(kpi?.status === "drawn" && kpi.list.type === "kpi" && kpi.list.width).toBe(
      WIDTH + 2 * DEFAULT_THEME.density.kpiPadding,
    );
  });

  it("names the blocks it cannot draw", () => {
    const pie = gallery("pie-countries");
    expect(
      blockDrawList(pie.blocks[0] as DashboardData["blocks"][number], pie, { width: WIDTH }),
    ).toBeUndefined();
    expect(
      JSON.parse(JSON.stringify(dashboardDrawList(pie, { width: WIDTH }).blocks[0])),
    ).toMatchObject({
      id: pie.blocks[0]?.id,
      blockType: pie.blocks[0]?.type,
      status: "unsupported",
      reason: "type",
    });
    const targets = gallery("target-kpi-states");
    const onTrack = dashboardDrawList(targets, { width: WIDTH }).blocks.find(
      (b) => b.id === "on_track",
    );
    expect(onTrack).toMatchObject({ blockType: "kpi", status: "drawn" });
  });

  const texts = blocksOf<TextData>("text");

  it("covers the gallery's text blocks", () => {
    expect(texts.length).toBeGreaterThan(3);
  });

  const runText = (runs: { text: string }[]) => squash(runs.map((r) => r.text).join(""));

  for (const { name, block, data } of texts) {
    it(`${name}/${block.id} reads every paragraph, heading and item the web text shows`, () => {
      const list = blockDrawList(block, data, { width: WIDTH }) as TextDrawList;
      const html = renderText(block, { data, theme: DEFAULT_THEME, paint: cssPaint });
      const prose = first(parseXml(html), (e) => hasClass(e, "hm-prose")) as El;
      const web = all(prose, (e) => ["p", "li", "h2", "h3"].includes(e.tag)).map((e) =>
        squash(words(e)),
      );
      expect(
        list.blocks.flatMap((b) => ("items" in b ? b.items.map(runText) : [runText(b.runs)])),
      ).toEqual(web);
      const note = first(parseXml(html), (e) => hasClass(e, "hm-text-preset"));
      expect(list.note).toBe(note ? words(note) : undefined);
    });
  }

  it("keeps bold, links, headings and list numbering in text runs", () => {
    const data = GLOBAL_SALES as unknown as DashboardData;
    const block: TextData = {
      type: "text",
      id: "notes",
      span: 12,
      style: "note",
      values: {},
      markdown:
        "## Summary\n\nSales **grew** in [Europe](https://example.com/europe).\n\n3. third\n4. fourth",
    } as TextData;
    const list = blockDrawList(block, data, { width: WIDTH }) as TextDrawList;
    expect(list).toMatchObject({ type: "text", style: "note", size: 13, lineHeight: 18 });
    expect(list.blocks).toEqual([
      { kind: "h", level: 2, runs: [{ text: "Summary" }] },
      {
        kind: "p",
        runs: [
          { text: "Sales " },
          { text: "grew", strong: true },
          { text: " in " },
          { text: "Europe", href: "https://example.com/europe" },
          { text: "." },
        ],
      },
      { kind: "ol", start: 3, items: [[{ text: "third" }], [{ text: "fourth" }]] },
    ]);
    expect(
      dashboardDrawList({ ...data, blocks: [block] }, { width: WIDTH }).blocks[0],
    ).toMatchObject({
      blockType: "text",
      status: "drawn",
      title: "",
    });
  });

  it("matches the web note for withheld values", () => {
    const data = GLOBAL_SALES as unknown as DashboardData;
    const cases: [TextData["values"], string | undefined][] = [
      [
        { customers: { value: null, presetOnly: true, singleOnly: "countries" } },
        "Can't add up Customers across countries. Pick one.",
      ],
      [{ customers: { value: null, presetOnly: true } }, "Pick a preset to see Customers"],
      [{}, undefined],
    ];
    for (const [values, expected] of cases) {
      const block = {
        type: "text",
        id: "notes",
        span: 12,
        style: "note",
        values,
        markdown: "Customers: {{customers}}",
      } as TextData;
      const html = renderText(block, { data, theme: DEFAULT_THEME, paint: cssPaint });
      const note = first(parseXml(html), (e) => hasClass(e, "hm-text-preset"));
      const list = blockDrawList(block, data, { width: WIDTH }) as TextDrawList;
      expect(note ? words(note) : undefined).toBe(expected);
      expect(list.note).toBe(expected);
    }
  });

  it("shows a KPI label on up to two lines on phones, with the full label as the title", () => {
    const label = (title: string) => {
      const block = { ...kpi("long", "revenue", 123, 120), title };
      const data = dashboard("one", "One", [block]);
      const list = blockDrawList(block, data, { width: 120, device: "phone" }) as ChartDrawList;
      return list.items.filter(
        (item) => item.type === "text" && item.fill === "textMuted" && item.size === 12,
      );
    };
    const two = label("Revenue, no target named");
    expect(two).toHaveLength(2);
    expect(two.map((t) => t.type === "text" && t.text).join(" ")).toBe("Revenue, no target named");
    expect(two.some((t) => t.type === "text" && t.title !== undefined)).toBe(false);
    const long = "Net revenue after refunds, chargebacks, partner fees and regional sales tax";
    const cut = label(long);
    expect(cut).toHaveLength(2);
    expect(cut.every((t) => t.type === "text" && t.title === long)).toBe(true);
    expect(cut[1]?.type === "text" && cut[1].text.endsWith("…")).toBe(true);
  });

  describe("KPI change placement", () => {
    const short = kpi("short", "revenue", 123, 120);
    const long = kpi("long", "revenue", 123_456_789, 1);
    const none = kpi("none", "revenue", 1_234_567_890, undefined);
    const dollars = (data: DashboardData): DashboardData => ({
      ...data,
      metrics: {
        ...data.metrics,
        revenue: {
          ...(data.metrics.revenue as MetricInfo),
          format: { type: "currency", currency: "USD", compact: false },
        },
      },
    });
    const withTarget: KpiData = {
      ...long,
      target: (gallery("target-kpi-states").blocks.find((b) => b.id === "on_track") as KpiData)
        .target as NonNullable<KpiData["target"]>,
    };
    const beside = (other: KpiData) => dollars(dashboard("pair", "Pair", [short, other]));
    const spark = kpi("spark", "revenue", 123, 120, {
      sparkline: { grain: "month", buckets: ["2026-09-01", "2026-10-01"], values: [120, 123] },
    });
    const single = kpi("single", "revenue", 12_345_678, 12_000_000, { span: 8 });
    const nested: DashboardData = {
      ...dashboard("many", "Many", [short, long, spark, { ...short, id: "other" }]),
      layoutGroups: [
        {
          span: 12,
          direction: "row",
          card: true,
          blocks: [
            { span: 6, direction: "column", card: false, blocks: ["short", "long"] },
            { span: 6, direction: "row", card: false, blocks: ["spark", "other"] },
          ],
        },
      ],
    };
    const nestedSingle: DashboardData = {
      ...dashboard("one", "One", [single]),
      layoutGroups: [
        {
          span: 12,
          direction: "row",
          card: true,
          blocks: [{ span: 10, direction: "column", card: false, blocks: ["single"] }],
        },
      ],
    };
    const report = (breaks: string[]): DashboardData => ({
      ...dashboard("report", "Report", [short, long]),
      report: { breaks },
    });
    const pad = DEFAULT_THEME.density.kpiPadding;
    const placed = (list: ChartDrawList) => {
      const texts = list.items.filter((i) => i.type === "text");
      const value = texts[1];
      const delta = texts.find((i) => /^[\u25B2\u25BC]/.test(i.text));
      const spark = list.items.some((i) => i.type === "path") ? KPI_SPARK_COLUMN : 0;
      const edge = list.width - pad - spark;
      if (!delta || !value) return { at: "none", right: 0, edge };
      const right = delta.x + textWidth(delta.text, { size: 14, weight: 500 });
      return { at: delta.y > value.y + 5 ? "below" : "inline", right, edge };
    };
    const drawn = (data: DashboardData, width: number) =>
      new Map(
        dashboardDrawList(data, { width }).blocks.flatMap((b) =>
          b.blockType === "kpi" && b.status === "drawn"
            ? [[b.id, placed(b.list as ChartDrawList)] as const]
            : [],
        ),
      );
    const alone = (data: DashboardData, id: string, width: number) => {
      const block = data.blocks.find((b) => b.id === id) as KpiData;
      return placed(blockDrawList(block, data, { width: width + 2 * pad }) as ChartDrawList).at;
    };
    const cases: [string, DashboardData, string[][]][] = [
      [
        "global sales",
        GLOBAL_SALES as unknown as DashboardData,
        [["revenue", "orders", "aov", "refund_rate"]],
      ],
      [
        "nested strips",
        nested,
        [
          ["short", "long"],
          ["spark", "other"],
        ],
      ],
      ["nested singleton", nestedSingle, [["single"]]],
      ["report", report([]), [["short", "long"]]],
      ["report with a break", report(["long"]), [["short"], ["long"]]],
      ["no comparison beside a change", beside(none), [["short", "none"]]],
      ["a target KPI beside a change", beside(withTarget), [["short", "long"]]],
    ];
    const widths = Array.from({ length: 51 }, (_, i) => 279 + 3 * i);

    it.each(cases)("%s: one placement per strip, inside each tile", (_, data, strips) => {
      for (const width of widths) {
        const shown = drawn(data, width);
        for (const strip of strips) {
          const at = new Set(strip.map((id) => shown.get(id)?.at).filter((a) => a !== "none"));
          expect(at.size, `${strip.join(",")} at ${width}`).toBeLessThanOrEqual(1);
          for (const id of strip) {
            const p = shown.get(id);
            expect(p && p.right <= p.edge, `${id} at ${width}`).toBe(true);
          }
        }
      }
    });

    it("lets KPIs without a change and report breaks leave their neighbours alone", () => {
      for (const width of widths) {
        const lone = alone(dollars(dashboard("one", "One", [short])), "short", width);
        expect(drawn(beside(none), width).get("short")?.at).toBe(lone);
        const split = drawn(report(["long"]), width);
        expect(split.get("short")?.at).toBe(lone);
        expect(split.get("long")?.at).toBe(alone(report([]), "long", width));
      }
      expect(drawn(report([]), 210).get("short")?.at).toBe("below");
      expect(drawn(report(["long"]), 210).get("short")?.at).toBe("inline");
    });
  });

  it("sizes report prose as the report page body", () => {
    const data = { ...(GLOBAL_SALES as unknown as DashboardData), report: { breaks: [] } };
    const block = {
      type: "text",
      id: "body",
      span: 12,
      style: "lede",
      values: {},
      markdown: "Body.",
    } as TextData;
    const list = blockDrawList(block, data, { width: WIDTH }) as TextDrawList;
    expect(list).toMatchObject({ style: "lede", ...REPORT_TYPE });
  });

  it("orders pages by file name before resolving nav, as the web build does", () => {
    const unordered = ["z", "a"].map((name) => ({ name, title: name, report: false }));
    expect(drawNav(undefined, unordered)[0]?.pages.map((p) => p.name)).toEqual(["a", "z"]);
    expect(drawNav([{ page: "z" }], unordered).flatMap((g) => g.pages.map((p) => p.name))).toEqual([
      "z",
      "a",
    ]);
  });

  const pages = [
    { name: "sales", title: "Sales", report: false },
    { name: "trends", title: "Trends", report: false },
    { name: "2026-10", title: "October 2026 report", report: true },
  ];

  it("lists every page in one group without nav", () => {
    expect(drawNav(undefined, pages)).toEqual([
      {
        group: null,
        pages: [
          { name: "sales", title: "Sales", label: "Sales", kind: "dashboard" },
          { name: "trends", title: "Trends", label: "Trends", kind: "dashboard" },
          {
            name: "2026-10",
            title: "October 2026 report",
            label: "October 2026 report",
            kind: "report",
          },
        ],
      },
    ]);
  });

  it("follows nav's order, groups and labels, and puts left-out pages under Other", () => {
    expect(
      drawNav(
        [
          { page: "trends", label: "Overview" },
          { group: "Finance", pages: ["2026-10"] },
        ],
        pages,
      ),
    ).toEqual([
      {
        group: null,
        pages: [{ name: "trends", title: "Trends", label: "Overview", kind: "dashboard" }],
      },
      {
        group: "Finance",
        pages: [
          {
            name: "2026-10",
            title: "October 2026 report",
            label: "October 2026 report",
            kind: "report",
          },
        ],
      },
      {
        group: "Other",
        pages: [{ name: "sales", title: "Sales", label: "Sales", kind: "dashboard" }],
      },
    ]);
  });
});
