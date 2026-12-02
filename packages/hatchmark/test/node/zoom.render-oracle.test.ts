import path from "node:path";
import type {
  DashboardData,
  LineData,
  Series,
  TimeAxis,
  Value,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { formatValue } from "@hatchmark/render/format.js";
import { renderDashboardBlocks, type ZoomPayload, zoomCard } from "@hatchmark/render/page.js";
import { bucketRange, zoomBlock, zoomIndices } from "@hatchmark/render/zoom.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadAt, Oracle, removeProjects, run, writeExample } from "./fixture.js";

const TZ = "America/New_York";
const SQL: Record<string, string> = {
  revenue: "sum(amount) FILTER (WHERE status = 'paid')",
  customers: "count(DISTINCT customer_id) FILTER (WHERE status = 'paid')",
  avg_order_value:
    "sum(amount) FILTER (WHERE status = 'paid') / nullif(count(*) FILTER (WHERE status = 'paid'), 0)",
  refund_rate: "(count(*) FILTER (WHERE status = 'refunded'))::DOUBLE / nullif(count(*), 0)",
};
const blocks = [
  { type: "line", id: "cust_region", metrics: ["customers"], grain: "week", split: "region" },
  {
    type: "area",
    id: "cust_channel",
    metrics: ["customers"],
    grain: "month",
    grains: ["week", "month"],
    split: "channel",
    stack: true,
  },
  { type: "bar", id: "aov", metrics: ["avg_order_value"], grain: "month" },
  { type: "line", id: "refunds_day", metrics: ["refund_rate", "avg_order_value"], grain: "day" },
  {
    type: "area",
    id: "panels",
    metrics: ["customers"],
    grain: "week",
    split: "channel",
    stack: true,
    facet: "region",
  },
  {
    type: "area",
    id: "share",
    metrics: ["revenue"],
    grain: "week",
    split: "region",
    stack: "percent",
  },
];
const SPLIT: Record<string, string> = {
  cust_region: "region",
  cust_channel: "channel",
  panels: "channel",
  share: "region",
};
const RANGES: [string, unknown][] = [
  ["dst-spring", { start: "2026-02-20", end: "2026-04-10" }],
  ["dst-fall", { start: "2025-10-10", end: "2025-12-20" }],
  ["to-date", "last_90_days"],
  ["year", { start: "2025-10-01", end: "2026-10-01" }],
];
let oracle: Oracle;
const pages: [string, DashboardData][] = [];
beforeAll(async () => {
  oracle = await Oracle.open();
  for (const [name, range] of RANGES) {
    const root = await writeExample(
      {},
      { z: { title: "Z", period: { asOf: "latest_data", range, compare: "none" }, blocks } },
    );
    const { project } = await loadAt(root);
    const result = await run(root, project, "z");
    if (!result.data) throw new Error(JSON.stringify(result.diagnostics));
    pages.push([name, result.data]);
    if (pages.length === 1)
      await oracle.run(
        "CREATE TABLE orders AS SELECT * REPLACE (amount::DECIMAL(18,2) AS amount), timezone('" +
          TZ +
          "', ordered_at::TIMESTAMPTZ)::DATE AS day FROM read_csv('" +
          path.join(root, "data", "orders.csv") +
          "')",
      );
  }
}, 300_000);
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const dec = (t: string) =>
  JSON.parse(t.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
const figures = (html: string) =>
  [
    ...html.matchAll(
      /<figure class="hm-chart"[^>]*><script type="application\/json">(.*?)<\/script>/g,
    ),
  ].map((m) => dec(m[1] as string));
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const startOf = (axis: TimeAxis, i: number) =>
  i === 0 && (axis.buckets[0] ?? "") < axis.window.start
    ? axis.window.start
    : (axis.buckets[i] ?? "");
const endOf = (axis: TimeAxis, i: number) => axis.buckets[i + 1] ?? axis.window.end;

async function sql(metric: string, from: string, to: string, where: string) {
  const [row] = await oracle.rows(
    "SELECT " +
      SQL[metric] +
      " AS v FROM orders WHERE day >= DATE '" +
      from +
      "' AND day < DATE '" +
      to +
      "'" +
      where,
  );
  const v = row?.v as number | bigint | null | undefined;
  return v === null || v === undefined ? null : Number(v);
}
const eq = (col: string, v: unknown) =>
  v === null
    ? " AND " + col + " IS NULL"
    : " AND " + col + " = '" + String(v).replaceAll("'", "''") + "'";

it("every number a zoomed card's figures carry matches SQL over the zoomed buckets", async () => {
  const rand = seeded(1902);
  let checked = 0;
  const bad: string[] = [];
  for (const [name, data] of pages) {
    const html = renderDashboardBlocks(data);
    const payloads = [
      ...html.matchAll(/<script type="application\/json" data-hm-zoom>(.*?)<\/script>/g),
    ].map((m) => dec(m[1] as string) as ZoomPayload);
    for (const payload of payloads) {
      const whole = payload.block as LineData;
      const grains = whole.grains?.options ?? [
        { key: "", axis: whole.axis, series: whole.series, totals: whole.totals },
      ];
      for (let k = 0; k < (process.env.HM_SWEEP === "full" ? 30 : 6); k++) {
        const g = grains[Math.floor(rand() * grains.length)] as { axis: TimeAxis };
        const n = g.axis.buckets.length;
        if (n < 3) continue;
        const a = Math.floor(rand() * (n - 1));
        const b = a + 1 + Math.floor(rand() * (n - a - 1));
        const range = bucketRange(g.axis, a, b);
        const cut = zoomBlock(whole, range);
        const card = zoomCard(payload, range);
        const figs = figures(card);
        const views: {
          axis: TimeAxis;
          series: Series[];
          totals?: Value[] | undefined;
          where: string;
          tag: string;
        }[] = [];
        const src = cut ?? whole;
        if (src.facet) {
          for (const p of src.facet.panels)
            if (p.key !== undefined)
              views.push({
                axis: src.axis,
                series: p.series,
                totals: p.totals,
                where: eq("region", p.key),
                tag: "panel " + p.label,
              });
            else
              views.push({
                axis: src.axis,
                series: p.series,
                totals: p.totals,
                where: "SKIP",
                tag: "other",
              });
        } else if (src.grains)
          for (const o of src.grains.options)
            views.push({
              axis: o.axis,
              series: o.series,
              totals: o.totals,
              where: "",
              tag: "grain " + o.key,
            });
        else
          views.push({
            axis: src.axis,
            series: src.series,
            totals: src.totals,
            where: "",
            tag: "",
          });
        if (figs.length !== views.length) {
          bad.push(name + " " + whole.id + " figures " + figs.length + " vs views " + views.length);
          continue;
        }
        for (const [f, view] of views.entries()) {
          if (view.where === "SKIP") continue;
          const chart = figs[f] as {
            headers: string[];
            series: { text: string[] }[];
            total?: string[];
          };
          if (chart.headers.length !== view.axis.buckets.length)
            bad.push(
              name +
                " " +
                whole.id +
                " " +
                view.tag +
                " headers " +
                chart.headers.length +
                " vs " +
                view.axis.buckets.length,
            );
          for (let i = 0; i < view.axis.buckets.length; i++) {
            const from = startOf(view.axis, i);
            const to = endOf(view.axis, i);
            for (const [s, series] of view.series.entries()) {
              const split =
                series.splitValue === undefined
                  ? ""
                  : eq(SPLIT[whole.id] as string, series.splitValue);
              const want = await sql(series.metric, from, to, view.where + split);
              const info = payload.data.metrics[series.metric] as never;
              const texts = (["full", "compact"] as const).map((st) =>
                formatValue(want, info, payload.data.locale, st),
              );
              const got = chart.series[s]?.text[i] ?? "<none>";
              checked++;
              if (got.startsWith("\u2014") && (want === 0 || want === null)) continue;
              if (!texts.some((t) => got === t || got.startsWith(t + " ")))
                bad.push(
                  name +
                    " " +
                    whole.id +
                    " " +
                    view.tag +
                    " " +
                    series.key +
                    " " +
                    from +
                    " got " +
                    got +
                    " want " +
                    texts.join("|"),
                );
            }
            if (view.totals && chart.total && view.series[0]?.splitValue !== undefined) {
              const want = await sql(view.series[0].metric, from, to, view.where);
              const info = payload.data.metrics[view.series[0].metric] as never;
              const texts = (["full", "compact"] as const).map((st) =>
                formatValue(want, info, payload.data.locale, st),
              );
              const got = chart.total[i] ?? "<none>";
              checked++;
              if (!texts.some((t) => got === t || got.startsWith(t)))
                bad.push(
                  name +
                    " " +
                    whole.id +
                    " " +
                    view.tag +
                    " TOTAL " +
                    from +
                    " got " +
                    got +
                    " want " +
                    texts.join("|"),
                );
            }
          }
        }
        const shown = whole.grains
          ? cut?.grains?.options.find((o) => o.key === (g as never as { key: string }).key)
          : cut;
        if (whole.grains && !shown && zoomIndices(g.axis, range) !== undefined)
          bad.push(
            name +
              " " +
              whole.id +
              " picked on " +
              (g as never as { key: string }).key +
              " " +
              range.from +
              ".." +
              range.to +
              " left that grain whole (selected-grain idx " +
              JSON.stringify(zoomIndices(whole.axis, range)) +
              ")",
          );
      }
    }
  }
  expect(checked).toBeGreaterThan(0);
  expect(bad).toEqual([]);
}, 600_000);
