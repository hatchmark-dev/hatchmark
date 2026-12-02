import type {
  BarData,
  DashboardData,
  KpiData,
  LineData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { chartRuntimeData, chartTable, describeChart } from "@hatchmark/render/describe.js";
import { pageStyles, renderFragment, usesTargets } from "@hatchmark/render/page.js";
import {
  attainmentPercent,
  chartTargets,
  kpiJudgement,
  kpiMeter,
} from "@hatchmark/render/target.js";
import { DEFAULT_THEME } from "@hatchmark/render/theme.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

function variant(name: string): DashboardData {
  const data = GALLERY.find((v) => v.variant === name)?.data;
  if (!data) throw new Error(`no gallery variant ${name}`);
  return data;
}
const ctx = (data: DashboardData) => ({ data, theme: DEFAULT_THEME, paint: { attrs: () => "" } });
const chart = <T extends LineData | BarData>(name: string) => {
  const data = variant(name);
  return { data, block: data.blocks[0] as T };
};
const isFiniteNumber = (v: unknown): v is number => typeof v === "number";
const count = (html: string, needle: string) => html.split(needle).length - 1;
const firstSvg = (data: DashboardData) => {
  const html = renderFragment(data);
  return html.slice(html.indexOf("<svg"), html.indexOf("</svg>"));
};
const kpiCards = (html: string) =>
  html
    .replace(/<span class="hm-kt-(?:gm|pv)"[^>]*>[^<]*<\/span>/g, "")
    .split('<div class="hm-kt"')
    .slice(1)
    .map((part) => part.slice(part.indexOf(">") + 1, part.indexOf("</div></div>")));

describe("chart targets", () => {
  it("draws a per-series target on a plain line and keeps the total out of an unstacked split", () => {
    const own = chart<LineData>("target-split-series");
    const targets = chartTargets(own.block, ctx(own.data));
    expect(targets?.tracks.map((t) => [t.label, t.drawn])).toEqual([
      ["North America FY plan", true],
      ["Europe FY plan", true],
      ["Asia-Pacific FY plan", true],
      ["Latin America FY plan", true],
      ["Total FY plan", false],
    ]);
  });

  it("draws only the total on a stacked area, and nothing on a chart stacked to 100%", () => {
    const { block, data } = chart<LineData>("target-split-total");
    expect(chartTargets(block, ctx(data))?.tracks.map((t) => t.drawn)).toEqual([true]);
    const percent = chartTargets({ ...block, percent: true }, ctx(data));
    expect(percent?.tracks.every((t) => !t.drawn)).toBe(true);
  });

  it("judges a KPI by comparing its value with the target directly", () => {
    const t = (value: number, pace?: number) => ({
      id: "plan",
      label: "Plan",
      value,
      ...(pace === undefined ? {} : { pace }),
      attainment: null,
    });
    expect(kpiJudgement(12, t(10), "up")).toBe("ahead");
    expect(kpiJudgement(12, t(10), "down")).toBe("behind");
    expect(kpiJudgement(-50, t(-100), "up")).toBe("ahead");
    expect(kpiJudgement(-150, t(-100), "up")).toBe("behind");
    expect(kpiJudgement(10, t(10), "down")).toBe("even");
    expect(kpiJudgement(10, t(10), "up")).toBe("even");
    expect(kpiJudgement(6, t(20, 5), "up")).toBe("ahead");
    expect(kpiJudgement(12, t(10), "neutral")).toBe("neutral");
    expect(kpiJudgement(null, t(10), "up")).toBeUndefined();
  });

  it("draws the total on a stacked chart of one series, and its own track without a total", () => {
    const { block, data } = chart<LineData>("target-area");
    const own = chartTargets({ ...block, stack: true }, ctx(data));
    expect(own?.tracks.map((t) => t.drawn)).toEqual([true]);
    const split = chart<BarData>("target-bar-stacked");
    const [first] = split.block.series;
    if (!first) throw new Error("no series");
    const single = chartTargets({ ...split.block, series: [first] }, ctx(split.data));
    expect(single?.tracks.map((t) => [t.series, t.drawn])).toEqual([[undefined, true]]);
  });

  it("draws no absolute window rule on a chart stacked to 100%", () => {
    const { block, data } = chart<BarData>("target-bar-window");
    const percent = { ...block, stack: true, percent: true as const };
    expect(chartTargets(percent, ctx(data))?.window?.drawn).toBe(false);
    const html = firstSvg({ ...data, blocks: [percent] });
    expect(html).not.toContain("hm-target");
    expect(html).not.toContain("for the period");
  });

  it("takes attainment from the data, not from the series it is drawn on", () => {
    const { block, data } = chart<BarData>("target-bar-window");
    const window = block.target?.window;
    if (!window) throw new Error("no window");
    const moved = {
      ...block,
      target: {
        ...block.target,
        id: "plan",
        label: "FY plan",
        metric: "revenue",
        window: { ...window, actual: ((window.pace ?? window.value) as number) / 2 },
      },
    };
    const runtime = chartRuntimeData(moved, ctx(data));
    expect(runtime.targets?.[0]?.att?.[0]).toBe("50%");
  });
});

describe("line and area targets", () => {
  it("draws the target over the actual line so equal values keep it visible", () => {
    const html = firstSvg(variant("target-line"));
    const actual = html.indexOf('stroke-width="1.75"');
    expect(actual).toBeGreaterThan(-1);
    expect(html.indexOf("hm-target")).toBeGreaterThan(actual);
  });

  it("carries target, pace and attainment in the pinned readout", () => {
    const { block, data } = chart<LineData>("target-pace");
    const html = renderFragment(data);
    const runtime = chartRuntimeData(block, ctx(data));
    const [row] = runtime.targets ?? [];
    expect(html).toContain('class="hm-rtv-0 ');
    expect(html).toContain(`>${row?.pace?.at(-1)}</text>`);
    expect(html).toContain(`>${row?.att?.at(-1)}</text>`);
    expect(html).toContain(">Attained<");
  });

  it("draws the target as one dashed path with the key above the plot", () => {
    const html = firstSvg(variant("target-line"));
    expect(count(html, "hm-target")).toBe(1);
    expect(html).toContain('stroke-dasharray="6 3"');
    expect(html).toContain('class="hm-tkey"');
    expect(html).toContain(">FY plan<");
  });

  it("breaks the target path where the target has no value", () => {
    const html = firstSvg(variant("target-gaps"));
    const path = /<path d="([^"]+)"[^>]*hm-target/.exec(html)?.[1] ?? "";
    expect(count(path, "M")).toBe(2);
  });

  it("marks pace in the partial bucket and names it in the key", () => {
    const html = firstSvg(variant("target-pace"));
    expect(html).toContain("Pace to date");
    expect(count(html, 'stroke-width="1.5"/>')).toBeGreaterThanOrEqual(2);
  });

  it("says why a hidden target shows nothing", () => {
    const html = firstSvg(variant("target-hidden"));
    expect(html).not.toContain("hm-target");
    expect(html).toContain(
      "Quarterly plan not shown at this grain: it would split the target's buckets",
    );
  });
});

describe("bar targets", () => {
  it("draws a haloed tick on every bar that has a target", () => {
    const html = firstSvg(variant("target-bar-categories"));
    expect(count(html, "hm-target")).toBe(10);
  });

  it("puts each value label past the bar's target tick", () => {
    const { block, data } = chart<BarData>("target-bar-categories");
    const html = firstSvg(data);
    const ticks = [...html.matchAll(/<line x1="([\d.]+)"[^>]*hm-target/g)].map((m) => Number(m[1]));
    const labels = [...html.matchAll(/<text x="([\d.]+)"[^>]*>(\$[\d.]+K)</g)].map((m) =>
      Number(m[1]),
    );
    expect(ticks).toHaveLength(block.axis.kind === "category" ? block.axis.categories.length : 0);
    ticks.forEach((x, i) => {
      expect(labels[i]).toBeGreaterThan(x);
    });
  });

  it("draws a window target as one dashed rule with its pace", () => {
    const html = firstSvg(variant("target-bar-window"));
    expect(html).toContain("FY plan for the period");
    expect(count(html, 'stroke-dasharray="6 3"')).toBeGreaterThanOrEqual(2);
  });

  it("draws the total target over a stacked bar, not one per segment", () => {
    const { block, data } = chart<BarData>("target-bar-stacked");
    const html = firstSvg(data);
    expect(count(html, "hm-target")).toBe(block.series[0]?.values.length);
  });
});

describe("KPI targets", () => {
  it("keeps three rows in every state so cards line up", () => {
    for (const name of ["target-kpi-states", "target-kpi-edges"]) {
      const data = variant(name);
      const withTarget = data.blocks.filter((b) => (b as KpiData).target !== undefined).length;
      const cards = kpiCards(renderFragment(data));
      expect(cards).toHaveLength(withTarget);
      for (const card of cards) {
        expect(count(card, "hm-kt-row")).toBe(1);
        expect(count(card, "hm-kt-bar")).toBe(1);
        expect(count(card, "hm-kt-note")).toBe(1);
      }
    }
  });

  it("states ahead, behind and neutral by direction, and marks the surplus past the target", () => {
    const html = renderFragment(variant("target-kpi-states"));
    const cards = kpiCards(html);
    expect([...html.matchAll(/class="hm-kt" data-hm-t="(\w+)"/g)].map((m) => m[1])).toEqual([
      "ahead",
      "behind",
      "ahead",
      "behind",
    ]);
    expect(cards[2]).toContain('style="width:100%"');
    expect(cards[2]).toContain("hm-kt-plus");
    expect(cards[1]).toMatch(/style="width:9\d(\.\d)?%"/);
    expect(cards[1]).not.toContain("hm-kt-plus");
    expect(cards[0]).toContain("of pace");
    expect(cards[3]).toContain("of target");
  });

  it("speaks the attainment once and hides the visual rows from assistive tech", () => {
    const [first] = kpiCards(renderFragment(variant("target-kpi-states")));
    expect(first).toContain(
      '<div class="hm-sr">Revenue is 3% ahead of its $1.14M pace; FY plan $1.86M</div>',
    );
    expect(count(first ?? "", 'aria-hidden="true"')).toBe(3);
  });

  it("explains each state without attainment in words", () => {
    const cards = kpiCards(renderFragment(variant("target-kpi-edges")));
    const text = cards.map((c) =>
      c
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    expect(text[0]).toContain("118% of target");
    expect(text[1]).toBe("FY plan hidden A segment is on that the target can't follow");
    expect(text[2]).toBe("FY plan hidden A filter is on that the target can't follow");
    expect(text[3]).toBe("No FY plan for this period");
    expect(text[4]).toBe(
      "Orders is 38 ahead of its 0 Orders plan Target is zero or below Orders plan 0",
    );
    expect(text[6]).toBe(
      "Revenue is $7,400 behind its \u2212$5,000 Loss ceiling Target is zero or below Loss ceiling \u2212$5,000",
    );
  });
});

describe("KPI meter", () => {
  it.each([
    ["behind", 50, 100, { fill: 0.5, tick: 1, surplus: 0 }],
    ["ahead", 125, 100, { fill: 1, tick: 0.8, surplus: 0.2 }],
    ["equal", 100, 100, { fill: 1, tick: 1, surplus: 0 }],
    ["no value yet", 0, 100, { fill: 0, tick: 1, surplus: 0 }],
    ["zero target", 38, 0, { fill: 1, tick: 0, surplus: 1 }],
    ["zero value and target", 0, 0, undefined],
    ["negative value", -5, 100, undefined],
    ["negative target", 5, -1, undefined],
    ["null value", null, 100, undefined],
    ["null target", 100, null, undefined],
    ["no target", 100, undefined, undefined],
  ] as const)("%s: %s against %s", (_, actual, against, expected) => {
    const meter = kpiMeter(actual, against);
    expect(meter).toEqual(expected);
    if (meter === undefined || !isFiniteNumber(actual) || !isFiniteNumber(against)) return;
    const scale = Math.max(actual, against);
    expect(meter.fill * scale).toBeCloseTo(actual);
    expect(meter.tick * scale).toBeCloseTo(against);
    expect((meter.fill - meter.tick) * scale).toBeCloseTo(
      meter.surplus * scale - Math.max(0, against - actual),
    );
    expect(Math.max(meter.fill, meter.tick)).toBe(1);
  });

  it("draws every card's bar from its own value and target", () => {
    const data = variant("target-kpi-share");
    const cards = kpiCards(renderFragment(data));
    const kpis = data.blocks as KpiData[];
    cards.forEach((card, i) => {
      const kpi = kpis[i] as KpiData;
      const meter = kpiMeter(kpi.value, kpi.target?.pace ?? kpi.target?.value);
      const style = (part: string) =>
        new RegExp(`class="hm-kt-${part}" style="([^"]*)"`).exec(card)?.[1] ?? null;
      const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
      expect(card).toContain('<div class="hm-kt-bar" aria-hidden="true">');
      if (meter === undefined) {
        expect(style("fill"), kpi.id).toBeNull();
        expect(style("tick"), kpi.id).toBeNull();
        return;
      }
      expect(style("fill"), kpi.id).toBe(`width:${pct(meter.fill)}`);
      expect(style("tick"), kpi.id).toBe(`left:${pct(meter.tick)}`);
      expect(style("plus"), kpi.id).toBe(
        meter.surplus > 0 ? `left:${pct(meter.tick)};width:${pct(meter.surplus)}` : null,
      );
    });
  });

  it("colours the bar by the judgement, so the surplus is bad when lower is better", () => {
    const html = renderFragment(variant("target-kpi-share"));
    const states = [...html.matchAll(/class="hm-kt" data-hm-t="(\w+)"/g)].map((m) => m[1]);
    expect(states).toEqual(["ahead", "behind", "even", "ahead", "behind", "ahead", "behind"]);
    const css = pageStyles({ runtime: "hatchmark.js", fonts: {} }, DEFAULT_THEME, {
      targets: true,
    });
    expect(css).toContain(
      ".hm-kt:is([data-hm-t=ahead],[data-hm-t=even]) .hm-kt-bar{--hm-kt:var(--hm-good)}",
    );
    expect(css).toContain(".hm-kt[data-hm-t=behind] .hm-kt-bar{--hm-kt:var(--hm-bad)}");
    expect(css).toContain("background:color-mix(in srgb,var(--hm-kt) 45%,var(--hm-card))");
    expect(css).toContain(".hm-kt-bar:empty{background:none}");
    expect(css).not.toContain("hm-kt-over");
  });
});

describe("KPI target labels", () => {
  const read = (data: DashboardData) =>
    kpiCards(renderFragment(data)).map((card) => {
      const lead = /<span class="hm-kt-lead">(.*?)<\/span><\/div>/.exec(card)?.[1] ?? "";
      return {
        lead: lead
          .replace(/<[^>]+>/g, "")
          .replace(/\s+/g, " ")
          .trim(),
        tone: /class="hm-kt-att( hm-(good|bad))?"/.exec(lead)?.[2] ?? null,
        note: /<div class="hm-kt-note"[^>]*>(.*)$/.exec(card)?.[1]?.replace(/<[^>]+>/g, ""),
        spoken: /<div class="hm-sr">(.*?)<\/div>/.exec(card)?.[1],
      };
    });
  const withKpis = (blocks: Partial<KpiData>[]): DashboardData => {
    const data = variant("target-kpi-share");
    const base = data.blocks[0] as KpiData;
    return {
      ...data,
      blocks: blocks.map((b, i) => ({ ...base, id: `k${i}`, ...b }) as KpiData),
    };
  };
  const plan = (value: number, attainment: number | null) => ({
    id: "plan",
    label: "Plan",
    metric: "orders",
    value,
    attainment,
  });

  it("states the share of the target or pace above the bar, and names the numbers below it", () => {
    const cards = read(variant("target-kpi-share"));
    expect(cards.map((c) => c.lead)).toEqual([
      "112% of target",
      "92% of pace",
      "100% of target",
      "89% of target",
      "118% of target",
      "Target is zero or below",
      "Target is zero or below",
    ]);
    expect(cards.map((c) => c.tone)).toEqual(["good", "bad", "good", "good", "bad", null, null]);
    expect(cards.map((c) => c.note)).toEqual([
      "Q3 plan $5.5M",
      "Pace 13,490 \u00B7 Orders plan 22,000",
      "AOV goal $90.00",
      "Refund ceiling 3.5%",
      "Refund ceiling 3.5%",
      "Orders plan 0",
      "Loss ceiling \u2212$5,000",
    ]);
    expect(cards.map((c) => c.spoken)).toEqual([
      "Revenue is 12% ahead of its $5.5M Q3 plan",
      "Orders is 8% behind its 13,490 pace; Orders plan 22,000",
      "Average order value is level with its $90.00 AOV goal",
      "Refund rate is 11% below its 3.5% Refund ceiling, lower is better",
      "Refund rate is 18% above its 3.5% Refund ceiling, lower is better",
      "Orders is 38 ahead of its 0 Orders plan",
      "Revenue is $7,400 behind its \u2212$5,000 Loss ceiling",
    ]);
  });

  it("rounds half-percent ties away from zero in the label and the sentence alike", () => {
    const cards = read(
      withKpis([
        { metric: "orders", value: 29, target: plan(200, 29 / 200) },
        { metric: "orders", value: 201, target: plan(200, 201 / 200) },
        { metric: "orders", value: 141, target: plan(200, 141 / 200) },
      ]),
    );
    expect(cards.map((c) => c.lead)).toEqual(["15% of target", "101% of target", "71% of target"]);
    expect(cards.map((c) => c.spoken)).toEqual([
      "Orders is 85% behind its 200 Plan",
      "Orders is 1% ahead of its 200 Plan",
      "Orders is 29% behind its 200 Plan",
    ]);
  });

  it("never says 0% ahead or behind, and says level with only when the value equals the target", () => {
    const cards = read(
      withKpis([
        { metric: "orders", value: 99.6, target: plan(100, 0.996) },
        { metric: "orders", value: 100.4, target: plan(100, 1.004) },
        { metric: "orders", value: 100, target: plan(100, 1) },
        { metric: "orders", value: 99.4, target: plan(100, 0.994) },
      ]),
    );
    expect(cards.map((c) => c.spoken)).toEqual([
      "Orders is less than 1% behind its 100 Plan",
      "Orders is less than 1% ahead of its 100 Plan",
      "Orders is level with its 100 Plan",
      "Orders is 1% behind its 100 Plan",
    ]);
    expect(cards.map((c) => c.lead)).toEqual([
      "100% of target",
      "100% of target",
      "100% of target",
      "99% of target",
    ]);
  });

  it("speaks the difference in points for a percent metric with a zero or negative target", () => {
    const cards = read(
      withKpis([
        { metric: "refund_rate", value: 0.012, target: { ...plan(0, null), label: "Ceiling" } },
        { metric: "refund_rate", value: 0.004, target: { ...plan(-0.01, null), label: "Ceiling" } },
      ]),
    );
    expect(cards.map((c) => c.spoken)).toEqual([
      "Refund rate is 1.20 pp above its 0.0% Ceiling, lower is better",
      "Refund rate is 1.40 pp above its \u22121.0% Ceiling, lower is better",
    ]);
  });

  it("drops the ahead and behind words from the visible rows", () => {
    for (const name of ["target-kpi-share", "target-kpi-states", "target-kpi-edges"]) {
      const visible = renderFragment(variant(name)).replace(/<div class="hm-sr">.*?<\/div>/g, "");
      expect(visible).not.toMatch(/>(Ahead|Behind|On track)</);
    }
  });
});

describe("attainment percent", () => {
  const oracle = (a: bigint, ka: number, b: bigint, kb: number): number => {
    const num = 100n * a * 10n ** BigInt(kb);
    const den = b * 10n ** BigInt(ka);
    let q = num / den;
    const rest = num - q * den;
    if (2n * (rest < 0n ? -rest : rest) >= den) q += num < 0n ? -1n : 1n;
    return Number(q);
  };
  const number = (n: bigint, k: number) => Number(n) / 10 ** k;

  it.each([
    [29, 200, 15],
    [201, 200, 101],
    [0.705, 1, 71],
    [-0.145, 1, -15],
    [-29, 200, -15],
    [0.145, 1, 15],
    [1.005, 1, 101],
    [0, 5, 0],
  ])("%s against %s is %s%%", (value, against, percent) => {
    expect(attainmentPercent(value, against)).toBe(percent);
  });

  it("is null without both numbers or against a target of zero or below", () => {
    expect(attainmentPercent(null, 100)).toBeNull();
    expect(attainmentPercent(5, null)).toBeNull();
    expect(attainmentPercent(5, undefined)).toBeNull();
    expect(attainmentPercent(5, 0)).toBeNull();
    expect(attainmentPercent(5, -1)).toBeNull();
  });

  it("matches an exact rational oracle on random values and half-percent ties", () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let i = 0; i < 2000; i += 1) {
      const tie = i % 2 === 0;
      const kb = next(4);
      const ka = tie ? kb + next(3) : next(5);
      const c = BigInt(1 + next(5000));
      const b = tie ? 200n * c : BigInt(1 + next(1_000_000));
      const a = tie
        ? (2n * BigInt(next(400)) + 1n) * c * 10n ** BigInt(ka - kb)
        : BigInt(next(2_000_000));
      const signed = next(3) === 0 ? -a : a;
      const value = number(signed, ka);
      const against = number(b, kb);
      expect(attainmentPercent(value, against), `${value} / ${against}`).toBe(
        oracle(signed, ka, b, kb),
      );
    }
  });
});

describe("target text alternatives", () => {
  it("describes the target at the last position, with pace and attainment", () => {
    const { block, data } = chart<LineData>("target-pace");
    expect(describeChart(block, ctx(data))).toMatch(
      /FY plan \$[\d,]+ in Week of Sep 21, 2026, pace \$[\d,]+, \d+% attained\.$/,
    );
  });

  it("adds a target table after the data table", () => {
    const { block, data } = chart<LineData>("target-pace");
    const html = chartTable(block, ctx(data), "Revenue");
    expect(html).toContain("<caption>Revenue: FY plan</caption>");
    expect(count(html, "<table>")).toBe(2);
  });

  it("adds a window target's table to a category bar's screen-reader output", () => {
    const { block, data } = chart<BarData>("target-bar-window");
    const html = chartTable(block, ctx(data), "Revenue");
    expect(html).toContain("<caption>Revenue: FY plan for the period</caption>");
    expect(html).toMatch(
      /<th scope="col">Attained<\/th><\/tr><\/thead><tbody><tr><td>\$[\d,]+<\/td><td>\$[\d,]+<\/td><td>\d+%<\/td>/,
    );
  });

  it("gives the tooltip the target, pace and attainment at each position", () => {
    const { block, data } = chart<LineData>("target-pace");
    const runtime = chartRuntimeData(block, ctx(data));
    const [row] = runtime.targets ?? [];
    expect(row?.label).toBe("FY plan");
    expect(row?.text).toHaveLength(13);
    expect(row?.pace?.slice(-2)).toEqual(["", expect.stringMatching(/^\$[\d,]+$/)]);
    expect(row?.att?.at(-1)).toMatch(/^\d+%$/);
  });

  it("leaves the tooltip alone when the target is hidden", () => {
    const { block, data } = chart<LineData>("target-hidden");
    expect(chartRuntimeData(block, ctx(data)).targets).toBeUndefined();
  });
});

describe("target styles", () => {
  it("adds the target styles only to pages that have a target", () => {
    const assets = { fonts: {}, runtime: "" };
    expect(usesTargets(variant("target-line"))).toBe(true);
    expect(usesTargets(variant("line-incomplete-mark"))).toBe(false);
    expect(pageStyles(assets, DEFAULT_THEME)).not.toContain(".hm-kt{");
    expect(pageStyles(assets, DEFAULT_THEME, { targets: true })).toContain(".hm-kt{");
  });
});
