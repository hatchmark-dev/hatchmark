import { formatSpan } from "@hatchmark/render/format.js";
import {
  cssPaint,
  DEFAULT_THEME,
  type RenderContext,
  renderBlocks,
  type ZoomPayload,
  zoomCard,
} from "@hatchmark/render/index.js";
import { esc } from "@hatchmark/render/svg.js";
import {
  bucketRange,
  parseZoom,
  zoomable,
  zoomBlock,
  zoomIndices,
} from "@hatchmark/render/zoom.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const decode = (text: string) =>
  JSON.parse(text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));

const payloads = (html: string): ZoomPayload[] =>
  [...html.matchAll(/<script type="application\/json" data-hm-zoom>(.*?)<\/script>/g)].map((m) =>
    decode(m[1] as string),
  );

const charts = (card: string, grain?: string): Record<string, unknown>[] => {
  const html =
    grain === undefined
      ? card
      : card.slice(card.indexOf(`class="hm-grain-panel" data-hm-grain="${grain}"`));
  return [
    ...html.matchAll(
      /<figure class="hm-chart"[^>]*><script type="application\/json">(.*?)<\/script>/g,
    ),
  ].map((m) => decode(m[1] as string));
};

const blank = (v: unknown) => Array.isArray(v) && v.every((t) => t === "");

function drop(chart: unknown): unknown {
  if (Array.isArray(chart)) return chart.map(drop);
  if (typeof chart !== "object" || chart === null) return chart;
  return Object.fromEntries(
    Object.entries(chart).flatMap(([k, v]) =>
      blank(v) || (k === "partial" && Array.isArray(v) && v.length === 0) ? [] : [[k, drop(v)]],
    ),
  );
}

function sliceNotes(notes: { at: [number, number] }[], first: number, count: number) {
  const last = first + count - 1;
  return notes
    .filter(({ at }) => at[1] >= first && at[0] <= last)
    .map((note) => ({
      ...note,
      at: [Math.max(note.at[0], first) - first, Math.min(note.at[1], last) - first],
    }));
}

function sliceChart(chart: unknown, first: number, count: number): unknown {
  if (Array.isArray(chart)) {
    return chart.every((v) => typeof v !== "object" || v === null)
      ? chart.slice(first, first + count)
      : chart.map((c) => sliceChart(c, first, count));
  }
  if (typeof chart !== "object" || chart === null) return chart;
  return Object.fromEntries(
    Object.entries(chart).map(([k, v]) =>
      k === "partial"
        ? [k, (v as number[]).filter((i) => i >= first && i < first + count).map((i) => i - first)]
        : k === "notes"
          ? [k, sliceNotes(v as { at: [number, number] }[], first, count)]
          : k === "colors" || k === "groups"
            ? [k, v]
            : [k, sliceChart(v, first, count)],
    ),
  );
}

const zoomed = GALLERY.filter((entry) => entry.component !== "restricted").flatMap((entry) =>
  entry.data.blocks
    .filter(zoomable)
    .map((block) => [`${entry.component}/${entry.variant}/${block.id}`, entry, block.id] as const),
);

describe("a zoomed chart reads exactly what the whole chart reads for the same buckets", () => {
  it("covers lines, areas, stacks, time bars, targets and grains", () => {
    const names = zoomed.map(([name]) => name).join(" ");
    for (const kind of ["line", "stacked", "bar", "target"]) expect(names).toContain(kind);
  });

  it.each(zoomed)("%s", (_, entry, id) => {
    const ctx: RenderContext = { data: entry.data, theme: DEFAULT_THEME, paint: cssPaint };
    const html = renderBlocks(entry.data.blocks, ctx);
    const payload = payloads(html).find((p) => p.block.id === id);
    if (!payload) throw new Error(`no zoom payload for ${id}`);
    const axis = payload.block.axis;
    const n = axis.buckets.length;
    if (n < 3) return;
    const first = 1;
    const last = n - 2 > first ? n - 2 : n - 1;
    const range = bucketRange(axis, first, last);
    expect(zoomIndices(axis, range)).toEqual([first, last]);
    const whole = zoomCard(payload, undefined);
    const part = zoomCard(payload, range);
    expect(payloads(part)).toEqual([payload]);
    const grain = payload.block.grains?.selected;
    const [wholeChart] = charts(whole, grain);
    const [partChart] = charts(part, grain);
    const { swatch: _s, kind: _k, ...rest } = wholeChart as Record<string, unknown>;
    const { swatch: _s2, kind: _k2, ...partRest } = partChart as Record<string, unknown>;
    expect(drop(partRest)).toEqual(drop(sliceChart(rest, first, last - first + 1)));
    const window = zoomBlock(payload.block, range)?.axis.window;
    if (!window) throw new Error(`no zoom window for ${id}`);
    expect(part).toContain(esc(formatSpan(window, entry.data.locale)));
    expect(whole).not.toContain(esc(formatSpan(window, entry.data.locale)));
  });
});

describe("parseZoom", () => {
  it.each([
    ["2026-02-01..2026-07-31", { from: "2026-02-01", to: "2026-07-31" }],
    ["2026-02-01..2026-02-01", { from: "2026-02-01", to: "2026-02-01" }],
    ["2026-07-31..2026-02-01", undefined],
    ["2026-02-30..2026-03-01", undefined],
    ["2026-02-01..2026-13-01", undefined],
    ["2026-00-10..2026-03-01", undefined],
    ["2026-02-01..2026-04-31", undefined],
    ["9999-99-99..9999-99-99", undefined],
    ["2026-02-01..2026-03-01..2026-04-01", undefined],
    ["2026-2-1..2026-3-1", undefined],
    ["", undefined],
  ])("%s", (text, want) => expect(parseZoom(text)).toEqual(want));
});
