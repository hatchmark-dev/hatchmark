import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

afterAll(async () => {
  await removeProjects();
});

function orders(): string {
  const lines = ["order_id,ordered_at,status,channel,amount,price,big,tiny,net"];
  let id = 0;
  for (const m of ["05", "06"])
    for (let d = 1; d <= 28; d++)
      for (let k = 0; k < 3; k++) {
        id++;
        const channel = m === "06" && k === 0 ? "Wholesale" : "Online";
        const price = m === "05" ? "10.001" : "10.004";
        const net = m === "05" ? -5 : 2;
        lines.push(
          `${id},2026-${m}-${String(d).padStart(2, "0")}T1${k}:00:00Z,${id % 9 === 0 ? "refunded" : "paid"},${channel},${(50 + ((id * 37) % 200)).toFixed(2)},${price},${1e15 + id},0.0000${(id % 9) + 1},${net}`,
        );
      }
  return lines.join("\n") + "\n";
}
const signups =
  "signup_id,signed_at\n" +
  Array.from(
    { length: 40 },
    (_, i) => `${i},2026-05-${String(1 + (i % 28)).padStart(2, "0")}T09:00:00Z`,
  ).join("\n") +
  "\n";
const usd = { type: "currency", currency: "USD" };
const base = { type: "aggregate", table: "orders", time: "ordered_at" };
const PERIOD = {
  asOf: "2026-07-01",
  range: { last_complete: "month" },
  compare: "previous_period",
};
const ALL = "{{revenue}} | {{revenue.previous}} | {{revenue.change}} | {{revenue.change_pct}}";
const refs = (m: string) => `{{${m}}} | {{${m}.previous}} | {{${m}.change}} | {{${m}.change_pct}}`;
const METRICS = [
  "revenue",
  "signups",
  "wholesale",
  "avg_price",
  "big",
  "tiny",
  "net",
  "refund_rate",
];
const dash = (extra: Record<string, unknown> = {}) => ({
  title: "Probe",
  period: PERIOD,
  ...extra,
  blocks: [
    ...METRICS.map((m) => ({ type: "kpi", id: `k_${m}`, metric: m })),
    ...METRICS.map((m) => ({ type: "text", id: `t_${m}`, markdown: refs(m) })),
    {
      type: "text",
      id: "t_mixed",
      markdown:
        "{{revenue}} / {{signups}} / {{signups.previous}} / {{signups.change_pct}} / {{wholesale.change_pct}}",
    },
  ],
});
async function project(locale: string, dashboards: Record<string, unknown>) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Probe",
      locale,
      timezone: "America/New_York",
      sources: {
        orders: { type: "csv", path: "orders.csv" },
        signups: { type: "csv", path: "signups.csv" },
      },
    },
    "orders.csv": orders(),
    "signups.csv": signups,
    "metrics/revenue.yaml": metric(
      {
        ...base,
        label: "Revenue",
        aggregate: "sum",
        column: "amount",
        filters: [{ column: "status", op: "eq", value: "paid" }],
      },
      { ...usd, compact: true },
    ),
    "metrics/orders.yaml": metric({ ...base, label: "Orders", aggregate: "count" }),
    "metrics/refunded.yaml": metric({
      ...base,
      label: "Refunded",
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    }),
    "metrics/refund_rate.yaml": metric(
      { label: "Refund rate", type: "ratio", numerator: "refunded", denominator: "orders" },
      { type: "percent", decimals: 1 },
    ),
    "metrics/signups.yaml": metric({
      label: "Signups",
      type: "aggregate",
      table: "signups",
      time: "signed_at",
      aggregate: "count",
    }),
    "metrics/wholesale.yaml": metric({
      ...base,
      label: "Wholesale orders",
      aggregate: "count",
      filters: [{ column: "channel", op: "eq", value: "Wholesale" }],
    }),
    "metrics/avg_price.yaml": metric(
      { ...base, label: "Avg price", aggregate: "avg", column: "price" },
      usd,
    ),
    "metrics/big.yaml": metric({ ...base, label: "Big", aggregate: "sum", column: "big" }, usd),
    "metrics/tiny.yaml": metric({ ...base, label: "Tiny", aggregate: "sum", column: "tiny" }, usd),
    "metrics/net.yaml": metric({ ...base, label: "Net", aggregate: "sum", column: "net" }, usd),
    ...Object.fromEntries(Object.entries(dashboards).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
}
const strip = (h: string) =>
  h
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"');
function pick(html: string) {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(
    /<div class="hm-kpi"[\s\S]*?<div class="hm-kpi-label">([^<]*)<\/div><div class="hm-kpi-figure"[^>]*>([\s\S]*?)<\/div><div class="hm-kpi-note">([^<]*)<\/div>/g,
  ))
    out[`KPI ${m[1]}`] =
      strip(m[2] ?? "").replace(/\s*\((up|down|no change)[^)]*\)/, "") + "  ||  " + m[3];
  for (const m of html.matchAll(
    /<section class="hm-card hm-text[^"]*"[^>]*>[\s\S]*?<div class="hm-prose">([\s\S]*?)<\/div>/g,
  ))
    out[`TEXT ${Object.keys(out).length}`] = strip(m[1] ?? "");
  return out;
}
describe("text references print what the KPI of the same metric prints", () => {
  for (const locale of ["en-US", "de-DE", "ja-JP"])
    it(locale, async () => {
      const { root } = await project(locale, { probe: dash() });
      expect((await buildProject(root)).code).toBe(0);
      const shown = pick(await readFile(path.join(root, "dist", "probe", "index.html"), "utf8"));
      const kpis = Object.entries(shown).filter(([k]) => k.startsWith("KPI"));
      const texts = Object.entries(shown)
        .filter(([k]) => k.startsWith("TEXT"))
        .map(([, v]) => v.split(" | "));
      kpis.forEach(([, kpi], i) => {
        const [value, previous, , pct] = texts[i] as string[];
        expect(kpi.startsWith(value as string)).toBe(true);
        if (previous !== "\u2014") expect(kpi).toContain(`vs ${previous} in`);
        if (pct !== "\u2014" && !pct?.startsWith("0")) expect(kpi).toContain(pct as string);
      });
    });

  it("a KPI with its own compare and a comparison reference to the same metric do not disagree silently", async () => {
    const { root } = await project("en-US", {
      own: {
        title: "Own",
        period: PERIOD,
        blocks: [
          { type: "kpi", metric: "revenue", compare: "previous_year" },
          { type: "text", markdown: ALL },
        ],
      },
    });
    const { report } = await buildProject(root);
    const shown = pick(await readFile(path.join(root, "dist", "own", "index.html"), "utf8"));
    const kpi = shown["KPI Revenue"] as string;
    const previous = (shown["TEXT 1"] as string).split(" | ")[1] as string;
    const agree = kpi.includes(`vs ${previous} in`);
    const warned = ((report as { diagnostics?: { file?: string }[] }).diagnostics ?? []).some((d) =>
      d.file?.endsWith("own.yaml"),
    );
    expect(agree || warned).toBe(true);
  });
});
