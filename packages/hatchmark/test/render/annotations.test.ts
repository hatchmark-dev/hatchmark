import {
  layoutNotes,
  type PlacedNote,
  placeNotes,
  planNotes,
} from "@hatchmark/render/annotations.js";
import { renderBar } from "@hatchmark/render/bar.js";
import { CAPTION, type RenderContext } from "@hatchmark/render/chart.js";
import type {
  Annotation,
  BarData,
  DashboardData,
  LineData,
  TimeAxis,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { chartRuntimeData, describeChart } from "@hatchmark/render/describe.js";
import { facetBody } from "@hatchmark/render/facet.js";
import { renderLine } from "@hatchmark/render/line.js";
import { textWidth } from "@hatchmark/render/measure.js";
import { LAYOUTS } from "@hatchmark/render/spec/layout.js";
import { cssPaint, DEFAULT_THEME } from "@hatchmark/render/theme.js";
import { zoomBlock } from "@hatchmark/render/zoom.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

function variant<T extends LineData | BarData>(name: string): { block: T; data: DashboardData } {
  const data = GALLERY.find((v) => v.variant === name)?.data;
  if (!data) throw new Error(`no gallery variant ${name}`);
  return { block: data.blocks[0] as T, data };
}
const ctx = (data: DashboardData): RenderContext => ({
  data,
  theme: DEFAULT_THEME,
  paint: cssPaint,
});
const note = (from: string, to = from, label = "Mark"): Annotation => ({ label, from, to });
const at = (axis: TimeAxis, notes: Annotation[]) =>
  placeNotes(axis, notes).map((p) => [p.note.from, p.first, p.last]);

const MONTHS: TimeAxis = {
  kind: "time",
  grain: "month",
  buckets: ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01", "2026-05-01", "2026-06-01"],
  window: { start: "2026-01-01", end: "2026-07-01" },
};

function zoom(axis: TimeAxis, first: number, last: number, end: string): TimeAxis {
  return {
    ...axis,
    buckets: axis.buckets.slice(first, last + 1),
    window: { start: axis.buckets[first] as string, end },
  };
}

const ruleXs = (svg: string) =>
  [
    ...svg.matchAll(
      /<line x1="([-\d.]+)" y1="([-\d.]+)" x2="[-\d.]+" y2="([-\d.]+)" class="hm-note/g,
    ),
  ].map((m) => ({ x: Number(m[1]), y1: Number(m[2]), y2: Number(m[3]) }));
const attr = (svg: string, name: string) =>
  (new RegExp(`data-hm-${name}="([^"]+)"`).exec(svg)?.[1] ?? "").split(",").map(Number);

describe("placing annotations on a time axis", () => {
  it("puts a day in the bucket that holds it and a span across every bucket it covers", () => {
    expect(at(MONTHS, [note("2026-03-31"), note("2026-02-15", "2026-04-02")])).toEqual([
      ["2026-03-31", 2, 2],
      ["2026-02-15", 1, 3],
    ]);
  });

  it("leaves out marks outside the window and clips spans at its edges", () => {
    expect(
      at(MONTHS, [
        note("2025-12-31"),
        note("2026-07-01"),
        note("2025-11-01", "2026-01-10"),
        note("2026-06-20", "2026-09-01"),
        note("2025-01-01", "2027-01-01"),
      ]),
    ).toEqual([
      ["2025-11-01", 0, 0],
      ["2026-06-20", 5, 5],
      ["2025-01-01", 0, 5],
    ]);
  });

  it("leaves out a day in the clipped part of a first bucket that starts before the window", () => {
    const clipped = { ...MONTHS, window: { start: "2026-01-15", end: "2026-07-01" } };
    expect(at(clipped, [note("2026-01-10"), note("2026-01-20")])).toEqual([["2026-01-20", 0, 0]]);
  });

  it("follows a zoomed axis: the same mark at its new index, and none once it is outside", () => {
    const zoomed = zoom(MONTHS, 2, 4, "2026-06-01");
    expect(
      at(zoomed, [
        note("2026-04-14"),
        note("2026-02-01"),
        note("2026-06-01"),
        note("2026-01-01", "2026-12-31"),
      ]),
    ).toEqual([
      ["2026-04-14", 1, 1],
      ["2026-01-01", 0, 2],
    ]);
  });

  it("keeps the marks on a zoomed chart and its grains, and draws only those inside the zoom", () => {
    const { block, data } = variant<LineData>("annotation-grains");
    const zoomed = zoomBlock(block, { from: "2026-03-01", to: "2026-06-30" });
    if (zoomed === undefined) throw new Error("no zoom");
    expect(zoomed.annotations).toEqual(block.annotations);
    const launch = placeNotes(zoomed.axis, zoomed.annotations);
    expect(launch.map((p) => [p.note.label, zoomed.axis.buckets[p.first]])).toEqual([
      ["Spring launch", "2026-04-01"],
    ]);
    for (const option of zoomed.grains?.options ?? []) {
      expect(placeNotes(option.axis, zoomed.annotations).map((p) => p.note.label)).toEqual([
        "Spring launch",
      ]);
    }
    const svg = renderLine(zoomed, ctx(data), { width: 800, height: 300 });
    expect(svg).toContain(">Spring launch</text>");
    expect(svg).not.toContain(">Holiday season</text>");
  });

  it("puts a day in the week that holds it", () => {
    const { block } = variant<BarData>("annotation-bars");
    const axis = block.axis as TimeAxis;
    const [placed] = placeNotes(axis, [note("2026-11-27")]);
    expect(axis.buckets[placed?.first ?? -1]).toBe("2026-11-23");
  });

  it("places the marks on each grain's own buckets in a grain switch", () => {
    const { block } = variant<LineData>("annotation-grains");
    const options = block.grains?.options ?? [];
    expect(options.length).toBe(3);
    for (const option of options) {
      const launch = placeNotes(option.axis, block.annotations).find((p) => !p.span);
      const i = launch?.first ?? -1;
      expect((option.axis.buckets[i] as string) <= "2026-04-14").toBe(true);
      expect((option.axis.buckets[i + 1] ?? "9999") > "2026-04-14").toBe(true);
    }
  });
});

describe("drawing annotations", () => {
  it("draws a dashed rule at the bucket's x and a label above the plot", () => {
    const { block, data } = variant<LineData>("annotation-day");
    const svg = renderLine(block, ctx(data), { width: 800, height: 300 });
    const [x0 = 0, x1 = 0, n = 0] = attr(svg, "x");
    const [, top = 0, , bottom = 0] = attr(svg, "plot");
    const x = (i: number) => x0 + (i * (x1 - x0)) / (n - 1);
    const rules = ruleXs(svg);
    expect(rules.map((l) => l.x)).toEqual([x(26), x(29)].map((v) => Math.round(v * 10) / 10));
    for (const rule of rules) {
      expect(rule.y1).toBeLessThan(top);
      expect(rule.y2).toBe(bottom);
    }
    expect(svg).toContain(">Black Friday</text>");
    expect(svg).toContain(">Cyber Monday</text>");
  });

  it("draws nothing and keeps the plot where it was without annotations", () => {
    const { block, data } = variant<LineData>("annotation-day");
    const { annotations: _, ...bare } = block;
    const svg = renderLine(bare, ctx(data), { width: 800, height: 300 });
    expect(svg).not.toContain("hm-note");
    const outside = renderLine(
      { ...bare, annotations: [note("2026-12-25", "2026-12-25", "Christmas")] },
      ctx(data),
      { width: 800, height: 300 },
    );
    expect(outside).toBe(svg);
  });

  it("shades each span from the start of its first bucket to the end of its last", () => {
    const { block, data } = variant<LineData>("annotation-spans");
    const svg = renderLine(block, ctx(data), { width: 900, height: 320 });
    const [x0 = 0, x1 = 0, n = 0] = attr(svg, "x");
    const step = (x1 - x0) / (n - 1);
    const bands = [
      ...svg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"[^>]*class="hm-note/g),
    ];
    expect(bands.length).toBe(3);
    const months = block.axis.buckets;
    const great = bands[1];
    const first = months.indexOf("2007-12-01");
    const last = months.indexOf("2009-06-01");
    expect(Number(great?.[1])).toBeCloseTo(x0 + (first - 0.5) * step, 0);
    expect(Number(great?.[2])).toBeCloseTo((last - first + 1) * step, 0);
  });

  it("stops a day's rule above the bar and its value label", () => {
    const { block, data } = variant<BarData>("annotation-bars");
    const svg = renderBar(block, ctx(data), { width: 900, height: 320 });
    const [, , , bottom = 0] = attr(svg, "plot");
    const [rule] = ruleXs(svg);
    expect(rule?.y2).toBeLessThan(bottom - 40);
  });

  it("labels only the panels a facet marks as labelled; every panel draws the rule", () => {
    const { block, data } = variant<LineData>("annotation-facet");
    const panel = (notes: boolean) =>
      renderLine(
        block,
        {
          ...ctx(data),
          panel: {
            title: "Online store",
            extent: [],
            dated: false,
            labels: { value: true },
            notes,
          },
        },
        { width: 300, height: 200 },
      );
    expect(panel(true)).toContain(">Black Friday</text>");
    expect(panel(false)).not.toContain(">Black Friday</text>");
    expect(ruleXs(panel(false)).length).toBe(1);
    expect(attr(panel(false), "plot")).toEqual(attr(panel(true), "plot"));
  });

  it.each([320, 390])(
    "numbers the marks and lists the full labels under a %ipx chart when a label would be cut",
    (width) => {
      const { block, data } = variant<LineData>("annotation-day");
      const long = "November expansion and new distribution agreement signed";
      const notes: Annotation[] = [
        { label: long, from: "2026-11-27", to: "2026-11-27" },
        { label: "Second event on the previous day", from: "2026-11-26", to: "2026-11-28" },
      ];
      const plain = renderLine(block, ctx(data), { width, height: 240 });
      const svg = renderLine({ ...block, annotations: notes }, ctx(data), { width, height: 240 });
      const texts = [
        ...svg.matchAll(/<text x="([-\d.]+)"([^>]*)>(?:<title>[^<]*<\/title>)?([^<]*)<\/text>/g),
      ];
      const listed = texts.map((m) => m[3]).join(" ");
      expect(listed).not.toContain("\u2026");
      for (const word of [...long.split(" "), "Second", "previous"]) expect(listed).toContain(word);
      for (const [, x, attrs, text] of texts) {
        const w = textWidth(text as string, { size: CAPTION });
        const shift = /text-anchor="end"/.test(attrs as string)
          ? w
          : /text-anchor="middle"/.test(attrs as string)
            ? w / 2
            : 0;
        expect(Number(x) - shift).toBeGreaterThanOrEqual(-0.5);
        expect(Number(x) - shift + w).toBeLessThanOrEqual(width + 0.5);
      }
      expect(attr(svg, "plot")[3]).toBe(attr(plain, "plot")[3]);
      expect(attr(svg, "plot")[3]).toBeLessThan(Number(/height="([\d.]+)"/.exec(svg)?.[1]) - 40);
    },
  );

  it("keeps whole labels in the rows above the plot when they fit", () => {
    const { block, data } = variant<LineData>("annotation-day");
    const svg = renderLine(block, ctx(data), { width: 800, height: 300 });
    expect(svg).toContain(">Black Friday</text>");
    expect(svg).not.toMatch(/font-weight="500"[^>]*>1<\/text>/);
  });

  it("draws the marks on a chart whose window holds no values", () => {
    for (const name of ["annotation-day", "annotation-bars"]) {
      const { block, data } = variant<LineData | BarData>(name);
      const blank = {
        ...block,
        series: block.series.map((s) => ({ ...s, values: s.values.map(() => null) })),
      };
      const kinds = block.type === "bar" ? [blank] : [blank, { ...blank, type: "area" as const }];
      for (const chart of kinds) {
        const svg =
          chart.type === "bar"
            ? renderBar(chart as BarData, ctx(data), { width: 800, height: 300 })
            : renderLine(chart as LineData, ctx(data), { width: 800, height: 300 });
        expect(svg.match(/class="hm-note/g)?.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it("formats a span that ends on the last representable day", () => {
    const { block, data } = variant<LineData>("annotation-day");
    const open = {
      ...block,
      annotations: [{ label: "Open-ended", from: "2026-11-02", to: "9999-12-31" }],
    };
    expect(describeChart(open, ctx(data))).toContain(
      "Open-ended, Nov 2, 2026 \u2013 Dec 31, 9999.",
    );
    expect(renderLine(open, ctx(data), { width: 800, height: 300 })).toContain("hm-note");
  });

  it("names each mark in the tooltip data and the description", () => {
    const { block, data } = variant<LineData>("annotation-day");
    expect(chartRuntimeData(block, ctx(data)).notes).toEqual([
      {
        label: "Black Friday",
        when: "Nov 27, 2026",
        text: "Doorbuster prices ran from midnight to noon Eastern.",
        at: [26, 26],
      },
      { label: "Cyber Monday", when: "Nov 30, 2026", at: [29, 29] },
    ]);
    expect(describeChart(block, ctx(data))).toContain(
      "Marked: Black Friday, Nov 27, 2026: Doorbuster prices ran from midnight to noon Eastern.; Cyber Monday, Nov 30, 2026.",
    );
    const spans = variant<LineData>("annotation-spans");
    expect(describeChart(spans.block, ctx(spans.data))).toMatch(
      /Great Recession, Dec 2007 \u2013 Jun 2009: /,
    );
  });
});

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("annotation labels", () => {
  const LABELS = [
    "Black Friday",
    "Q4",
    "Recession",
    "Wind and solar pass coal",
    "No survey",
    "Launch",
  ];

  it("never overlap in a row, never cross another day's rule, and stay inside the plot", () => {
    const rand = random(20261130);
    for (let trial = 0; trial < 400; trial++) {
      const width = 150 + Math.floor(rand() * 1000);
      const count = 1 + Math.floor(rand() * 8);
      const xs = new Map<PlacedNote, number>();
      const placed: PlacedNote[] = Array.from({ length: count }, (_, k) => {
        const span = rand() < 0.3;
        const p = {
          note: {
            label: LABELS[Math.floor(rand() * LABELS.length)] as string,
            from: "a",
            to: span ? "b" : "a",
          },
          first: k,
          last: k,
          span,
        };
        xs.set(p, Math.round(rand() * width));
        return p;
      });
      const { rows } = planNotes(placed, (p) => xs.get(p) as number, 0, width);
      expect(rows === 1 || rows === 2).toBe(true);
      const layout = layoutNotes(placed, (p) => xs.get(p) as number, 0, width, rows);
      const boxes = placed.flatMap((p) => {
        const l = layout.get(p);
        if (l === undefined) return [];
        const w = textWidth(l.text, { size: CAPTION });
        expect(l.text === p.note.label || Array.from(l.text).length >= 4).toBe(true);
        return [{ p, row: l.row, a: l.end ? l.x - w : l.x, b: l.end ? l.x : l.x + w }];
      });
      for (const box of boxes) {
        expect(box.a).toBeGreaterThanOrEqual(-0.01);
        expect(box.b).toBeLessThanOrEqual(width + 0.01);
        expect(box.row).toBeLessThan(rows);
        for (const other of boxes) {
          if (other === box || other.row !== box.row) continue;
          expect(box.b <= other.a || other.b <= box.a).toBe(true);
        }
        for (const p of placed) {
          if (p === box.p || p.span) continue;
          const reach = layout.get(p)?.row ?? 0;
          const x = xs.get(p) as number;
          if (reach >= box.row) expect(x <= box.a || x >= box.b).toBe(true);
        }
      }
    }
  });
});

describe("annotation text at phone widths", () => {
  const LONG = "November expansion and new distribution agreement signed";
  const UNBROKEN = "W".repeat(60);
  const PHONES = [
    { viewport: 390, layout: LAYOUTS[5], outer: 358 },
    { viewport: 320, layout: LAYOUTS[6], outer: 288 },
  ];
  const svgs = (html: string) =>
    [...html.matchAll(/<svg [^>]*?width="([\d.]+)"[^>]*>([\s\S]*?)<\/svg>/g)].map((m) => ({
      width: Number(m[1]),
      body: m[2] as string,
    }));
  const texts = (body: string) =>
    [...body.matchAll(/<text x="([-\d.]+)"([^>]*)>(?:<title>[^<]*<\/title>)?([^<]*)<\/text>/g)].map(
      (m) => ({ x: Number(m[1]), attrs: m[2] as string, text: m[3] as string }),
    );
  function expectWhole(html: string, label: string) {
    const all = svgs(html);
    const shown = all.flatMap((s) => texts(s.body).map((t) => t.text));
    expect(shown.join(" ")).not.toContain("\u2026");
    const joined = shown.join("");
    for (const word of label.split(" ")) expect(joined).toContain(word);
    for (const { width, body } of all) {
      for (const { x, attrs, text } of texts(body)) {
        const w = textWidth(text, {
          size: CAPTION,
          weight: /font-weight="500"/.test(attrs) ? 500 : 400,
        });
        const shift = /text-anchor="end"/.test(attrs)
          ? w
          : /text-anchor="middle"/.test(attrs)
            ? w / 2
            : 0;
        expect(x - shift).toBeGreaterThanOrEqual(-0.5);
        expect(x - shift + w).toBeLessThanOrEqual(width + 0.5);
      }
    }
  }
  const relabel = (notes: Annotation[] | undefined, label: string) =>
    (notes ?? []).map((n) => (n.from === "2026-11-27" ? { ...n, label } : n));
  const facet = (block: LineData | BarData, data: DashboardData, phone: (typeof PHONES)[number]) =>
    facetBody(
      block as Parameters<typeof facetBody>[0],
      { ...ctx(data), layouts: [phone.layout] },
      block.title ?? "",
      "default",
      [phone.outer],
    );

  for (const phone of PHONES) {
    for (const label of [LONG, UNBROKEN]) {
      const name = label === LONG ? "a long label" : "an unbroken label";
      it(`keeps ${name} whole on a ${phone.viewport}px chart`, () => {
        const { block, data } = variant<LineData>("annotation-day");
        const svg = renderLine(
          { ...block, annotations: [{ label, from: "2026-11-27", to: "2026-11-27" }] },
          ctx(data),
          { width: phone.outer - 34, height: 240 },
        );
        expectWhole(svg, label);
      });

      it(`keeps ${name} whole under ${phone.viewport}px line small multiples`, () => {
        const { block, data } = variant<LineData>("annotation-facet");
        const html = facet(
          { ...block, annotations: relabel(block.annotations, label) },
          data,
          phone,
        );
        expect(html).toMatch(/data-hm-notes="n"/);
        expectWhole(html, label);
      });

      it(`keeps ${name} whole under ${phone.viewport}px bar small multiples`, () => {
        const { block, data } = variant<BarData>("annotation-bars");
        const panels = ["Online", "Retail", "Wholesale"].map((p) => ({
          label: p,
          series: block.series,
        }));
        const faceted = {
          ...block,
          annotations: [
            ...(block.annotations ?? []),
            { label, from: "2026-11-27", to: "2026-11-27" },
          ],
          facet: { column: "channel", panels },
        };
        expectWhole(facet(faceted, data, phone), label);
      });
    }
  }
});
