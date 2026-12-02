import path from "node:path";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, ScatterData } from "../../src/compiler/index.js";
import { runDashboardBindings } from "../../src/compiler/run.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const REGION: Record<string, string | null> = {
  "United States": "North America",
  Canada: "North America",
  Mexico: "Latin America",
  Brazil: "Latin America",
  Germany: "Europe",
  France: "Europe",
  Spain: "Europe",
  Japan: "Asia Pacific",
  Iceland: null,
  Norway: "Europe",
};
const COUNTRIES = [...Object.keys(REGION), ""];
const CHANNELS = ["Online store", "Marketplace", "Retail partners"];
const TIERS = [
  "T01",
  "T02",
  "T03",
  "T04",
  "T05",
  "T06",
  "T07",
  "T08",
  "T09",
  "Other",
  "(empty)",
  "",
];

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function orders(): string {
  const rand = random(118);
  const lines = ["order_id,ordered_at,country,region,channel,amount,customer_id,tier,paid"];
  for (let i = 0; i < 2400; i++) {
    const month = 1 + Math.floor(rand() * 6);
    const day = 1 + Math.floor(rand() * 28);
    const at = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T15:00:00Z`;
    const country = COUNTRIES[Math.floor(rand() * COUNTRIES.length)] as string;
    let region = country === "" ? "Europe" : (REGION[country] ?? "");
    if (country === "Norway" && rand() < 0.2) region = "";
    const channel = CHANNELS[Math.floor(rand() * CHANNELS.length)] as string;
    if (country === "Mexico" && channel === "Marketplace") region = "North America";
    const amount = (15 + rand() * 260).toFixed(2);
    const customer = Math.floor(rand() * 120);
    const tier = TIERS[customer % TIERS.length];
    const orderId = country === "Mexico" && channel === "Marketplace" ? "" : String(i);
    lines.push(
      [
        orderId,
        at,
        country,
        region,
        channel,
        amount,
        `c${String(customer).padStart(3, "0")}`,
        tier,
        rand() < 0.7,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

const on = (body: Record<string, unknown>, format: unknown) =>
  metric({ type: "aggregate", table: "orders", time: "ordered_at", ...body }, format);
const METRICS = {
  revenue: on({ label: "Revenue", aggregate: "sum", column: "amount" }, { type: "currency" }),
  orders: on({ label: "Orders", aggregate: "count", column: "order_id" }, { type: "number" }),
  buyers: on(
    { label: "Buyers", aggregate: "count_distinct", column: "customer_id" },
    { type: "number" },
  ),
  aov: metric(
    { label: "AOV", type: "ratio", numerator: "revenue", denominator: "orders" },
    { type: "currency" },
  ),
};
const PERIOD = { asOf: "2026-06-28", range: "year_to_date", compare: "none" };
const WINDOW = "ordered_at >= TIMESTAMP '2026-01-01' AND ordered_at < TIMESTAMP '2026-07-01'";
const S = (id: string, extra: Record<string, unknown>) => ({
  type: "scatter",
  id,
  x: "revenue",
  y: "aov",
  by: "country",
  size: "buyers",
  ...extra,
});

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let result: Awaited<ReturnType<typeof run>>;
let csv: string;

const blockOf = (d: DashboardData | undefined, id: string): ScatterData => {
  const b = d?.blocks.find((x) => x.id === id);
  if (b?.type !== "scatter") throw new Error(`no scatter ${id}`);
  return b;
};
const k = (v: unknown) => (v === null || v === undefined ? null : String(v));

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Scatter colour attacks",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": orders(),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    "segments/americas.yaml": {
      label: "Americas",
      filters: [{ column: "region", op: "in", values: ["North America", "Latin America"] }],
    },
    "dashboards/attack.yaml": {
      title: "Attack",
      period: PERIOD,
      filters: [{ type: "segment", id: "seg", segments: ["americas"] }],
      blocks: [
        S("nulls", { color: "region" }),
        S("many", { by: "customer_id", color: "tier", size: "revenue", y: "orders" }),
        S("limited", { color: "channel", limit: 5 }),
        S("plain", {}),
        S("plain_limited", { limit: 5 }),
        { type: "bar", id: "bars", metrics: ["revenue"], by: "channel", split: "region" },
      ],
    },
  });
  csv = path.join(project.root, "data/orders.csv");
  result = await run(project.root, project.project, "attack");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function grouped(by: string, color: string) {
  return oracle.rows(
    "SELECT " +
      by +
      " AS k, " +
      color +
      " AS c, CAST(sum(amount) AS DOUBLE) AS revenue, CAST(count(order_id) AS DOUBLE) AS orders, CAST(count(DISTINCT customer_id) AS DOUBLE) AS buyers FROM read_csv('" +
      csv +
      "') WHERE " +
      WINDOW +
      " GROUP BY ALL",
  );
}

describe("scatter colour against SQL", () => {
  it("every point equals SQL GROUP BY by, color (nulls, split with null, count distinct)", async () => {
    const b = blockOf(result.data, "nulls");
    const rows = (await grouped("country", "region")).filter((r) => r.orders !== 0);
    const placedRows = rows.filter((r) => Number(r.orders) > 0);
    expect(b.points.length).toBe(placedRows.length);
    for (const p of b.points) {
      const r = rows.find((x) => k(x.k) === k(p.key) && k(x.c) === k(p.color));
      expect(r, `${p.label}/${p.color}`).toBeDefined();
      expect(p.x).toBeCloseTo(Number(r?.revenue), 6);
      expect(p.size).toBe(Number(r?.buyers));
      expect(p.y).toBeCloseTo(Number(r?.revenue) / Number(r?.orders), 9);
    }
  });

  it("keeps a literal Other and (empty) apart from the Other bucket past 8 values", () => {
    const b = blockOf(result.data, "many");
    const labels = (b.colors ?? []).map((c) => c.label);
    const own = (b.colors ?? []).filter((c) => c.slot !== 0);
    const otherPts = b.points.filter((p) => (b.colors ?? [])[p.group ?? -1]?.slot === 0);
    expect(own.length).toBe(7);
    expect(labels.filter((l, i) => labels.indexOf(l) !== i)).toEqual([]);
    const bucket = (b.colors ?? []).filter((c) => c.slot === 0);
    expect(bucket.map((c) => c.label)).toEqual([
      `Other (${new Set(otherPts.map((p) => p.color)).size} more)`,
    ]);
    expect(bucket[0]?.points).toBe(otherPts.length);
    for (const p of b.points.filter((x) => x.color === "Other" || x.color === "(empty)")) {
      expect((b.colors ?? [])[p.group ?? -1]?.label).not.toMatch(/^Other \(/);
    }
  });

  it("keeps the limit's points by size, counting each category and colour pair", async () => {
    const b = blockOf(result.data, "limited");
    const rows = (await grouped("country", "channel")).filter((r) => Number(r.orders) > 0);
    rows.sort(
      (a, c) =>
        Number(c.buyers) - Number(a.buyers) ||
        String(a.k ?? "\uffff").localeCompare(String(c.k ?? "\uffff")) ||
        String(a.c).localeCompare(String(c.c)),
    );
    const want = rows.slice(0, 5);
    expect(b.points.map((p) => [k(p.key), k(p.color), p.size])).toEqual(
      want.map((r) => [k(r.k), k(r.c), Number(r.buyers)]),
    );
    expect((b.colors ?? []).reduce((n, c) => n + c.points, 0)).toBe(5);
    expect(blockOf(result.data, "plain_limited").points).toHaveLength(5);
  });

  it("warns about split categories from the points drawn, and counts undrawn parts in HM4070", async () => {
    const rows = await grouped("country", "region");
    const parts = new Map<string | null, number>();
    for (const r of rows.filter((x) => Number(x.orders) > 0)) {
      parts.set(k(r.k), (parts.get(k(r.k)) ?? 0) + 1);
    }
    const want = [...parts].filter(([, n]) => n > 1).length;
    const b = blockOf(result.data, "nulls");
    expect(b.points.filter((p) => p.key === "Mexico").length).toBe(1);
    const split = result.diagnostics.find(
      (d) => d.code === "HM4072" && d.pointer === "/blocks/0/color",
    );
    expect(want).toBeGreaterThan(0);
    expect(split?.message).toContain(`draws ${want} ${want === 1 ? "category" : "categories"}`);
    expect(split?.message).not.toContain("Mexico");
    const left = result.diagnostics.find(
      (d) => d.code === "HM4070" && d.message.includes('"nulls"'),
    );
    expect(left?.message).toContain(
      `leaves out ${rows.length - b.points.length} of ${rows.length} points`,
    );
  });

  it("keeps the key consistent with the points in every segment state", async () => {
    const config = project.project.config.spec;
    if (!config) throw new Error("no config");
    const executor = await createDuckDbExecutor({ root: project.root, config });
    try {
      const runs = await runDashboardBindings(project.project, "attack", executor, [
        { seg: [] },
        { seg: ["americas"] },
      ]);
      for (const [i, r] of runs.entries()) {
        const b = blockOf(r.data, "nulls");
        const colors = b.colors ?? [];
        expect(colors.length, `state ${i}`).toBeGreaterThan(0);
        expect(colors.reduce((n, c) => n + c.points, 0)).toBe(b.points.length);
        for (const p of b.points) expect(colors[p.group ?? -1]).toBeDefined();
      }
    } finally {
      await executor.close();
    }
  });

  it("draws every circle in its own point's colour", () => {
    if (!result.data) throw new Error("no data");
    const html = renderFragment(result.data);
    for (const id of ["nulls", "many", "limited"]) {
      const start = html.lastIndexOf("<figure", html.indexOf(`aria-describedby="hm-${id}-d"`));
      const section = html.slice(start, html.indexOf("</figure>", start));
      const circles = [
        ...section.matchAll(/<circle cx="([^"]+)" cy="([^"]+)" r="([^"]+)" class="([^"]+)"/g),
      ].map((m) => [m[1], m[2], m[3], m[4]]);
      const pts = section.match(/data-hm-pts="([^"]*)"/)?.[1] ?? "";
      const json = section.match(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/)?.[1];
      expect(json, id).toBeDefined();
      if (!json) continue;
      const chart = JSON.parse(json);
      const b = blockOf(result.data, id);
      const P = pts.split(",").map((p) => p.split(" "));
      let bad = 0;
      P.forEach(([cx, cy], i) => {
        const c = circles.find((x) => x[0] === cx && x[1] === cy);
        const slot = chart.colors?.[i];
        const want = slot === 0 ? "context" : `c${slot}`;
        if (!c || !String(c[3]).includes(want)) bad++;
      });
      expect(P).toHaveLength(b.points.length);
      expect(bad, id).toBe(0);
    }
  });
});

describe("scatter colour across two sources", () => {
  it("adds up to the plain scatter with x and y from different sources", async () => {
    const sessions = `${[
      "day,country,region,visits",
      "2026-02-01,Mexico,Latin America,100",
      "2026-02-02,Mexico,North America,50",
      "2026-02-03,Canada,North America,80",
      "2026-02-04,Brazil,Latin America,70",
    ].join("\n")}\n`;
    const sessionsNoRegion = `${[
      "day,country,visits",
      "2026-02-01,Mexico,150",
      "2026-02-03,Canada,80",
      "2026-02-04,Brazil,70",
    ].join("\n")}\n`;
    const ordersCsv = `${[
      "order_id,ordered_at,country,region,amount",
      "1,2026-02-01T10:00:00Z,Mexico,Latin America,10",
      "2,2026-02-01T10:00:00Z,Mexico,Latin America,30",
      "3,2026-02-02T10:00:00Z,Canada,North America,20",
      "4,2026-02-02T10:00:00Z,Brazil,Latin America,40",
    ].join("\n")}\n`;
    for (const [name, s] of [
      ["both", sessions],
      ["one", sessionsNoRegion],
    ] as const) {
      const p = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Two sources",
          timezone: "UTC",
          sources: {
            orders: { type: "csv", path: "data/orders.csv" },
            sessions: { type: "csv", path: "data/sessions.csv" },
          },
        },
        "data/orders.csv": ordersCsv,
        "data/sessions.csv": s,
        "metrics/revenue.yaml": metric({
          type: "aggregate",
          table: "orders",
          time: "ordered_at",
          label: "Revenue",
          aggregate: "sum",
          column: "amount",
        }),
        "metrics/visits.yaml": metric({
          type: "aggregate",
          table: "sessions",
          time: "day",
          label: "Visits",
          aggregate: "sum",
          column: "visits",
        }),
        "dashboards/two.yaml": {
          title: "Two",
          period: PERIOD,
          blocks: [
            {
              type: "scatter",
              id: "two",
              x: "revenue",
              y: "visits",
              by: "country",
              color: "region",
            },
            { type: "scatter", id: "twoplain", x: "revenue", y: "visits", by: "country" },
          ],
        },
      });
      const res = await run(p.root, p.project, "two");
      const b = res.data?.blocks.find((x) => x.id === "two") as ScatterData | undefined;
      const pl = res.data?.blocks.find((x) => x.id === "twoplain") as ScatterData | undefined;
      if (name === "one") {
        expect(
          res.diagnostics.some((d) => d.code === "HM2015"),
          name,
        ).toBe(true);
        continue;
      }
      expect(b, name).toBeDefined();
      const sum = (pts: ScatterData["points"], f: "x" | "y") => {
        const m: Record<string, number> = {};
        for (const p of pts) m[String(p.key)] = (m[String(p.key)] ?? 0) + Number(p[f]);
        return m;
      };
      expect(sum(b?.points ?? [], "x")).toEqual(sum(pl?.points ?? [], "x"));
      expect(sum(b?.points ?? [], "y")).toEqual(sum(pl?.points ?? [], "y"));
    }
  });
});
