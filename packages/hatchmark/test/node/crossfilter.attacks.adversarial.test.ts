import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BlockData, DashboardData, SegmentData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 });

const FULL = process.env.HM_SWEEP === "full";

const toggle = vi.hoisted(() => ({ fan: true, calls: 0, fanned: 0 }));
vi.mock("../../src/compiler/sql.js", async (orig) => {
  const m = await orig<typeof import("../../src/compiler/sql.js")>();
  return {
    ...m,
    fanGroupsQuerySql: (...a: Parameters<typeof m.fanGroupsQuerySql>) => {
      toggle.calls++;
      if (!toggle.fan) return undefined;
      const out = m.fanGroupsQuerySql(...a);
      if (out) toggle.fanned++;
      return out;
    },
  };
});

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AS_OF = "2026-06-30";
const q = (v: string) => "'" + v.replaceAll("'", "''") + "'";
const CHANS: (string | null)[] = [
  "Social",
  "social",
  "Social ",
  " Social",
  "Email",
  "Caf\u00e9",
  "Cafe\u0301",
  "O'Brien",
  "",
  null,
  "null",
  "Other",
];
const SCORES = ["0.3", "0.30000000000000004", "-0.0", "0.0", "2.5"];
const DAYS = ["2026-03-08", "2026-06-29", "2026-06-30", null];
const TSS = ["2026-01-01 10:00:00", "2026-01-01 10:00:00.5", "2026-03-08 02:30:00", null];
const BIGS = ["9007199254740993", "9007199254740992", "7"];
const COUNTRIES: (string | null)[] = [
  "US",
  "USA",
  "United States",
  "usa",
  "Atlantis",
  "",
  null,
  "DE",
  "Germany",
];

function factRows(seed: number, n: number, end: string): string[] {
  const random = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
  const s = (v: string | null) => (v === null ? "NULL" : q(v));
  const start = Date.parse("2025-05-01T00:00:00Z");
  const stop = Date.parse(end + "T21:00:00Z");
  const rows: string[] = [];
  for (let i = 0; i < n; i++) {
    const at = new Date(start + random() * (stop - start)).toISOString();
    const tier = random() < 0.08 ? "NULL" : String(1 + Math.floor(random() * 3));
    const flag = pick(["true", "false", "NULL"]);
    const amount = random() < 0.05 ? "NULL" : (Math.floor(random() * 30000) / 100).toFixed(2);
    rows.push(
      "(" +
        [
          "TIMESTAMPTZ " + q(at),
          s(pick(CHANS)),
          tier,
          "CAST(" + q(pick(SCORES)) + " AS DOUBLE)",
          flag,
          s(pick(DAYS)) + "::DATE",
          s(pick(TSS)) + "::TIMESTAMP",
          pick(BIGS) + "::BIGINT",
          s(pick(COUNTRIES)),
          q(pick(["paid", "paid", "paid", "refunded"])),
          amount + "::DECIMAL(18,2)",
          q("c" + Math.floor(random() * 40)),
        ].join(", ") +
        ")",
    );
  }
  return rows;
}

const PERIOD = { asOf: AS_OF, range: "last_12_months", compare: "previous_period" };
const PRESETS = {
  type: "period",
  id: "period",
  options: [
    "last_30_days",
    "last_90_days",
    "last_12_months",
    { start: "2026-01-01", end: "2026-03-15" },
  ],
  default: "last_12_months",
};
const KPI_METRICS = [
  "orders",
  "revenue",
  "customers",
  "refund_rate",
  "avg_amount",
  "refunds_total",
  "refund_share",
];
const KPIS = KPI_METRICS.map((m) => ({ type: "kpi", id: "k_" + m, metric: m }));
const DASHBOARDS: Record<string, unknown> = {
  strings: {
    title: "Strings",
    period: PERIOD,
    filters: [PRESETS],
    blocks: [
      ...KPIS,
      { type: "bar", id: "by_chan", metrics: ["orders"], by: "chan" },
      { type: "pie", id: "by_tier", metric: "orders", by: "tier" },
      { type: "bar_list", id: "by_flag", metric: "orders", by: "flag" },
      { type: "table", id: "by_score", by: ["score"], metrics: ["orders", "refund_rate"] },
    ],
  },
  temporal: {
    title: "Temporal",
    period: PERIOD,
    filters: [PRESETS],
    blocks: [
      ...KPIS,
      { type: "bar_list", id: "by_day", metric: "orders", by: "day" },
      { type: "pie", id: "by_big", metric: "orders", by: "big" },
    ],
  },
  geo: {
    title: "Geo",
    period: PERIOD,
    filters: [PRESETS],
    blocks: [
      ...KPIS,
      { type: "map", id: "countries", geo: "world-countries", region: "country", value: "orders" },
      { type: "bar", id: "by_country", metrics: ["orders"], by: "country" },
    ],
  },
  reveal: {
    title: "Reveal",
    period: PERIOD,
    filters: [PRESETS, { type: "select", id: "tier", label: "Tier", column: "tier" }],
    blocks: [
      ...KPIS,
      { type: "bar_list", id: "top_chan", metric: "orders", by: "chan", limit: 3 },
      { type: "pie", id: "by_flag", metric: "orders", by: "flag" },
      { type: "table", id: "by_score", by: ["score"], metrics: ["orders"] },
    ],
  },
  headers: {
    title: "Headers",
    period: PERIOD,
    filters: [
      PRESETS,
      { type: "select", id: "tier", label: "Tier", column: "tier" },
      { type: "segment", id: "segments", segments: ["big"] },
    ],
    blocks: [
      ...KPIS,
      { type: "bar", id: "by_chan", metrics: ["orders"], by: "chan" },
      { type: "bar_list", id: "by_flag", metric: "orders", by: "flag" },
    ],
  },
};

let root: string;
let oracle: Oracle;
const builds: Record<string, { code: number; report: any; html: Map<string, string> }> = {};

async function build(label: string, fan: boolean, args: string[] = ["--no-cache"]) {
  toggle.fan = fan;
  const out = path.join(root, "out-" + label);
  const t0 = Date.now();
  const built = await buildProject(root, [...args, "--out", out]);
  const html = new Map<string, string>();
  for (const name of Object.keys(DASHBOARDS)) {
    html.set(name, await readFile(path.join(out, name, "index.html"), "utf8").catch(() => ""));
  }
  builds[label] = { ...built, report: built.report, html };
  console.log(label, "ms", Date.now() - t0, "fanned", toggle.fanned, "calls", toggle.calls);
  return builds[label];
}

const segmentsOf = (html: string): SegmentData =>
  readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "{}",
    ),
  );

function views(data: SegmentData, key: string): [string, DashboardData][] {
  const [header = ""] = JSON.parse(key) as string[];
  const pick = data.picks?.[key];
  const base = data.states[header];
  if (pick === undefined || base === undefined) throw new Error("no pick " + key);
  const put = (view: DashboardData, own: BlockData[] = []) => ({
    ...view,
    blocks: view.blocks.map((b) => own.find((o) => o.id === b.id) ?? b),
  });
  const shown = base.data.periodFilter?.selected;
  return [
    ["shown", put(base.data, pick.blocks[""] ?? (shown ? pick.blocks[shown] : undefined))],
    ...Object.entries(base.periods?.presets ?? {}).map(([k, v]): [string, DashboardData] => [
      k,
      put(v, pick.blocks[k]),
    ]),
  ];
}

function categoryOrders(block: any, key: string): number | null | undefined {
  const at = (block.pick?.keys ?? []).indexOf(key);
  if (at < 0) return undefined;
  if (block.type === "bar") return block.series[0]?.values[at];
  if (block.type === "pie" || block.type === "donut") return block.slices[at]?.value;
  if (block.type === "bar_list") return block.rows[at]?.value;
  if (block.type === "table") return block.rows[at]?.values?.orders;
  if (block.type === "map") return block.regions[at]?.value;
  return undefined;
}

beforeAll(async () => {
  if (!FULL) return;
  oracle = await Oracle.open();
  const proj = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "attack",
      timezone: "America/New_York",
      sources: {
        facts: { type: "parquet", path: "data/facts.parquet" },
        refunds: { type: "parquet", path: "data/refunds.parquet" },
      },
    },
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "ordered_at",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    }),
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "ordered_at",
      aggregate: "count",
    }),
    "metrics/customers.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "ordered_at",
      aggregate: "count_distinct",
      column: "customer",
    }),
    "metrics/refunded.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "ordered_at",
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    }),
    "metrics/refund_rate.yaml": metric(
      { type: "ratio", numerator: "refunded", denominator: "orders" },
      { type: "percent" },
    ),
    "metrics/avg_amount.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "ordered_at",
      aggregate: "avg",
      column: "amount",
    }),
    "metrics/refunds_total.yaml": metric({
      type: "aggregate",
      table: "refunds",
      time: "ordered_at",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/refund_share.yaml": metric(
      { type: "ratio", numerator: "refunds_total", denominator: "revenue" },
      { type: "percent" },
    ),
    ...Object.fromEntries(
      Object.entries(DASHBOARDS).map(([n, s]) => ["dashboards/" + n + ".yaml", s]),
    ),
  });
  root = proj.root;
  await (await import("node:fs/promises")).mkdir(path.join(root, "data"), { recursive: true });
  const cols =
    "(ordered_at TIMESTAMPTZ, chan VARCHAR, tier INTEGER, score DOUBLE, flag BOOLEAN, day DATE, ts TIMESTAMP, big BIGINT, country VARCHAR, status VARCHAR, amount DECIMAL(18,2), customer VARCHAR)";
  await oracle.run("CREATE TABLE facts " + cols);
  await oracle.run("INSERT INTO facts VALUES " + factRows(7, 2500, AS_OF).join(","));
  await oracle.run("CREATE TABLE refunds " + cols);
  await oracle.run("INSERT INTO refunds VALUES " + factRows(9, 300, "2026-06-20").join(","));
  await oracle.run(
    "COPY facts TO " + q(path.join(root, "data/facts.parquet")) + " (FORMAT parquet)",
  );
  await oracle.run(
    "COPY refunds TO " + q(path.join(root, "data/refunds.parquet")) + " (FORMAT parquet)",
  );
  await build("fan", true);
  await build("solo", false);
  await build("fan2", true);
  await build("cold", true, []);
  await build("warm", true, []);
});

afterAll(async () => {
  oracle?.close();
  if (process.env.HM_KEEP !== "1") await removeProjects();
  else console.log("kept", root);
});

describe.skipIf(!FULL)(
  "crossfilter attacks against SQL and the per-value path (HM_SWEEP=full)",
  () => {
    it("builds a table by a timestamp column beside a KPI", async () => {
      const small = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "ts",
          timezone: "UTC",
          sources: { facts: { type: "csv", path: "data/facts.csv" } },
        },
        "data/facts.csv":
          "ordered_at,ts,amount\n2026-06-01T10:00:00Z,2026-01-01 10:00:00,5\n2026-06-02T10:00:00Z,2026-01-02 11:30:00,7\n",
        "metrics/orders.yaml": metric({
          type: "aggregate",
          table: "facts",
          time: "ordered_at",
          aggregate: "count",
        }),
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
          blocks: [
            { type: "kpi", id: "k", metric: "orders" },
            { type: "table", id: "by_ts", by: ["ts"], metrics: ["orders"] },
          ],
        },
      });
      toggle.fan = true;
      const built = await buildProject(small.root, ["--no-cache"]);
      console.log("ts build", built.code, JSON.stringify((built.report as any)?.diagnostics));
      expect(built.code).toBe(0);
    });

    it("builds a bar by a double column holding NaN and infinity beside a KPI", async () => {
      const o = await Oracle.open();
      const small = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "nan",
          timezone: "UTC",
          sources: { facts: { type: "parquet", path: "data/facts.parquet" } },
        },
        "metrics/orders.yaml": metric({
          type: "aggregate",
          table: "facts",
          time: "ordered_at",
          aggregate: "count",
        }),
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
          blocks: [
            { type: "kpi", id: "k", metric: "orders" },
            { type: "table", id: "by_x", by: ["x"], metrics: ["orders"] },
          ],
        },
      });
      await (await import("node:fs/promises")).mkdir(path.join(small.root, "data"), {
        recursive: true,
      });
      await o.run(
        "COPY (SELECT TIMESTAMPTZ '2026-06-01 10:00:00+00' AS ordered_at, x FROM (VALUES ('NaN'::DOUBLE), ('Infinity'::DOUBLE), (1.5), (1.5), ('-Infinity'::DOUBLE)) t(x)) TO " +
          q(path.join(small.root, "data/facts.parquet")) +
          " (FORMAT parquet)",
      );
      o.close();
      toggle.fan = true;
      const built = await buildProject(small.root, ["--no-cache"]);
      console.log("nan build", built.code, JSON.stringify((built.report as any)?.diagnostics));
      const html = await readFile(path.join(small.root, "dist", "d", "index.html"), "utf8").catch(
        () => "",
      );
      const seg = segmentsOf(html);
      console.log("nan options", JSON.stringify(seg.crossfilter), Object.keys(seg.picks ?? {}));
      expect(built.code).toBe(0);
    });

    it("budget sweep", async () => {
      const rows: unknown[] = [];
      for (const n of [16, 32, 48, 64]) {
        const o = await Oracle.open();
        const blocks = [
          ...Array.from({ length: 6 }, (_, i) => ({
            type: "kpi",
            id: "k" + i,
            metric: i % 2 ? "orders" : "revenue",
          })),
          { type: "bar", id: "by_chan", metrics: ["orders"], by: "chan" },
          { type: "table", id: "by_cust", by: ["customer"], metrics: ["orders", "revenue"] },
          { type: "line", id: "trend", metrics: ["orders", "revenue"], grain: "day" },
        ];
        const small = await writeProject({
          "hatchmark.yaml": {
            ...PROJECT_DEFAULTS,
            name: "budget",
            timezone: "UTC",
            sources: { facts: { type: "parquet", path: "data/facts.parquet" } },
          },
          "metrics/orders.yaml": metric({
            type: "aggregate",
            table: "facts",
            time: "ordered_at",
            aggregate: "count",
          }),
          "metrics/revenue.yaml": metric({
            type: "aggregate",
            table: "facts",
            time: "ordered_at",
            aggregate: "sum",
            column: "amount",
          }),
          "dashboards/d.yaml": { title: "D", period: PERIOD, filters: [PRESETS], blocks },
        });
        await (await import("node:fs/promises")).mkdir(path.join(small.root, "data"), {
          recursive: true,
        });
        await o.run(
          "COPY (SELECT TIMESTAMPTZ '2025-07-01 00:00:00+00' + INTERVAL (i * 37 % 365) DAY + INTERVAL (i % 24) HOUR AS ordered_at, 'channel-' || (i % " +
            n +
            ") AS chan, 'c' || (i % 60) AS customer, (i % 997) / 7.0 AS amount FROM range(20000) r(i)) TO " +
            q(path.join(small.root, "data/facts.parquet")) +
            " (FORMAT parquet)",
        );
        o.close();
        const built = await buildProject(small.root, ["--no-cache"]);
        const html = await readFile(path.join(small.root, "dist", "d", "index.html"), "utf8").catch(
          () => "",
        );
        const seg = segmentsOf(html);
        const codes = ((built.report as any)?.diagnostics ?? []).map(
          (d: any) => d.code + ":" + d.message.slice(0, 220),
        );
        rows.push({
          n,
          code: built.code,
          bytes: Buffer.byteLength(html),
          picks: Object.keys(seg.picks ?? {}).length,
          codes,
        });
      }
      console.log("budget", JSON.stringify(rows, null, 1));
    });

    it("builds", () => {
      for (const [label, b] of Object.entries(builds)) {
        console.log(
          label,
          b.code,
          JSON.stringify(
            b.report?.diagnostics?.map((d: any) => [d.code, d.severity, d.message.slice(0, 300)]),
          ),
        );
      }
      expect(builds.fan?.code).toBe(0);
      expect(toggle.fanned).toBeGreaterThan(0);
    });

    it("grouped and per-value paths agree byte for byte", () => {
      const diffs: string[] = [];
      for (const name of Object.keys(DASHBOARDS)) {
        const a = builds.fan?.html.get(name) ?? "";
        const b = builds.solo?.html.get(name) ?? "";
        if (a === b) continue;
        const sa = segmentsOf(a),
          sb = segmentsOf(b);
        const keys = new Set([...Object.keys(sa.picks ?? {}), ...Object.keys(sb.picks ?? {})]);
        for (const k of keys) {
          if (JSON.stringify(sa.picks?.[k]) !== JSON.stringify(sb.picks?.[k]))
            diffs.push(name + " " + k);
        }
        if (diffs.length === 0) diffs.push(name + " differs outside picks");
      }
      expect(diffs).toEqual([]);
    });

    it("is deterministic and cache-stable", () => {
      for (const name of Object.keys(DASHBOARDS)) {
        expect(builds.fan2?.html.get(name) === builds.fan?.html.get(name), name + " fan2").toBe(
          true,
        );
        expect(builds.cold?.html.get(name) === builds.fan?.html.get(name), name + " cold").toBe(
          true,
        );
        expect(builds.warm?.html.get(name) === builds.fan?.html.get(name), name + " warm").toBe(
          true,
        );
      }
    });

    it("orders under a pick equal the picked category's orders in its own block", () => {
      const problems: string[] = [];
      let checked = 0;
      for (const name of Object.keys(DASHBOARDS)) {
        const data = segmentsOf(builds.fan?.html.get(name) ?? "");
        console.log(
          name,
          "options",
          JSON.stringify(
            (data.crossfilter ?? []).map((c) => [c.id, c.options.map((o) => o.value)]),
          ),
        );
        for (const key of Object.keys(data.picks ?? {})) {
          const [header = "", id = "", option = ""] = JSON.parse(key) as string[];
          const blocks = data.crossfilter?.find((c) => c.id === id)?.blocks ?? [];
          const base = data.states[header];
          if (!base) continue;
          const baseViews = new Map<string, DashboardData>([
            ["shown", base.data],
            ...Object.entries(base.periods?.presets ?? {}),
          ]);
          for (const [view, d] of views(data, key)) {
            const k = d.blocks.find((b: any) => b.id === "k_orders") as any;
            for (const blockId of blocks) {
              const own = baseViews.get(view)?.blocks.find((b) => b.id === blockId);
              const want = categoryOrders(own, option);
              if (want === undefined) continue;
              checked++;
              const got = k?.value ?? 0;
              if ((want ?? 0) !== got)
                problems.push(
                  name +
                    " " +
                    key +
                    " " +
                    view +
                    " " +
                    blockId +
                    ": kpi " +
                    got +
                    " vs block " +
                    want,
                );
            }
          }
        }
      }
      console.log("checked", checked);
      expect(problems).toEqual([]);
    });

    it("chan picks match SQL", async () => {
      const problems: string[] = [];
      let n = 0;
      for (const name of ["strings", "reveal"]) {
        const data = segmentsOf(builds.fan?.html.get(name) ?? "");
        const shownKeys = new Set<string>();
        for (const [h, st] of Object.entries(data.states))
          for (const b of st.data.blocks)
            for (const k of b.pick?.keys ?? [])
              if (b.pick?.id === "chan" && k !== null) shownKeys.add(h + "|" + k);
        for (const key of Object.keys(data.picks ?? {})) {
          const [header, id, opt] = JSON.parse(key) as string[];
          if (id !== "chan") continue;
          if (!shownKeys.has(header + "|" + opt)) n++;
          const tiers = data.states[header ?? ""]?.select?.tier ?? [];
          const value = data.picks?.[key]?.select?.chan?.[0];
          for (const [view, d] of views(data, key)) {
            const k = d.blocks.find((b: any) => b.id === "k_orders") as any;
            const r = d.blocks.find((b: any) => b.id === "k_refund_rate") as any;
            const span = k?.current;
            if (!span) continue;
            const w =
              (tiers.length ? "tier IN (" + tiers.join(",") + ") AND " : "") +
              "chan = " +
              q(String(value)) +
              " AND CAST(timezone('America/New_York', ordered_at) AS DATE) >= DATE " +
              q(span.start) +
              " AND CAST(timezone('America/New_York', ordered_at) AS DATE) < DATE " +
              q(span.end);
            const [row = {}] = await oracle.rows(
              "SELECT count(*) AS n, count(*) FILTER (WHERE status='refunded') / nullif(count(*),0) AS rr FROM facts WHERE " +
                w,
            );
            if ((k?.value ?? 0) !== row.n)
              problems.push(key + " " + view + " orders " + k?.value + " != " + row.n);
            const rr = r?.value ?? null;
            if (
              (rr === null) !== (row.rr === null) ||
              (rr !== null && Math.abs(rr - Number(row.rr)) > 1e-12)
            )
              problems.push(key + " " + view + " rr " + rr + " != " + row.rr);
          }
        }
      }
      console.log("revealed chan picks", n);
      expect(problems).toEqual([]);
    });
  },
);
