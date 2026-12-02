import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { SegmentData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";
import { ended, horizonAt, type Range, windowSpan } from "./periods.oracle.js";

const ANCHORS = { week: "monday", quarter: "01-01", year: "01-01" };
const windowOf = (range: unknown, newest: bigint) =>
  range === "all_time"
    ? undefined
    : windowSpan(
        ended(range as Range, horizonAt(newest + 1n, "2026-06-30", "UTC"), ANCHORS).current,
        "UTC",
      );
async function newestOrder(file: string): Promise<bigint> {
  oracle ??= await Oracle.open();
  const [row] = await oracle.rows(
    `SELECT epoch_us(max(CAST(ordered_at AS TIMESTAMPTZ))) AS n FROM read_csv('${file}', header = true)`,
  );
  return BigInt(row?.n as number);
}

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const FULL = process.env.HM_SWEEP === "full";

type Row = Record<string, string | number | boolean | null>;
const cell = (v: Row[string]) =>
  v === null ? "" : typeof v === "string" ? JSON.stringify(v) : String(v);
function toCsv(rows: Row[]): string {
  const cols = Object.keys(rows[0] ?? {});
  return `${[cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c] ?? null)).join(","))].join("\n")}\n`;
}

const ORDERS = (n: number, extra: (i: number) => Row): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    ordered_at: new Date(Date.parse("2026-01-01T00:00:00Z") + i * 3_600_000 * 7).toISOString(),
    amount: (i * 37) % 500,
    ...extra(i),
  }));

const KPIS = [
  { type: "kpi", id: "k_revenue", metric: "revenue" },
  { type: "kpi", id: "k_orders", metric: "orders" },
];

async function build(rows: Row[], dashboards: Record<string, unknown>) {
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "attack",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": toCsv(rows),
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 250 }] },
    "metrics/revenue.yaml": metric({ ...base, aggregate: "sum", column: "amount" }),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    ...Object.fromEntries(Object.entries(dashboards).map(([n, s]) => [`dashboards/${n}.yaml`, s])),
  });
  const started = Date.now();
  const built = await buildProject(project.root);
  const pages = new Map<string, string>();
  for (const name of Object.keys(dashboards)) {
    const html = await readFile(path.join(project.root, "dist", name, "index.html"), "utf8").catch(
      () => undefined,
    );
    if (html !== undefined) pages.set(name, html);
  }
  return { ...built, root: project.root, pages, ms: Date.now() - started };
}

function segments(html: string | undefined): SegmentData | undefined {
  const m = (html ?? "").match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  return m ? (readSegments(JSON.parse(m[1] ?? "null")) as SegmentData) : undefined;
}

type Found = { code: string; severity: string; message: string };
const diagnostics = (report: unknown): Found[] =>
  ((report as { diagnostics?: Found[] }).diagnostics ?? []).filter(
    (d) => typeof d.code === "string",
  );

const D = (filters: unknown[], blocks: unknown[] = KPIS) => ({
  title: "D",
  period: { asOf: "2026-06-30", range: "all_time", compare: "none" },
  filters,
  blocks,
});

const kpis = (state: SegmentData["states"][string] | undefined) =>
  Object.fromEntries(
    (state?.data.blocks ?? [])
      .filter((b) => b.type === "kpi")
      .map((b) => [b.id, (b as { value?: unknown }).value ?? null]),
  );
const spanOf = (state: SegmentData["states"][string]) =>
  (
    state.data.blocks.find((x) => x.type === "kpi") as
      | { current?: { start: string; end: string } }
      | undefined
  )?.current;
const quote = (v: string) => `'${v.replaceAll("'", "''")}'`;

let oracle: Oracle | undefined;
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

async function sql(root: string, where: string, span?: { start: string; end: string }) {
  const file = path.join(root, "data/orders.csv");
  const within = span
    ? `(${where}) AND CAST(ordered_at AS DATE) >= DATE ${quote(span.start)} AND CAST(ordered_at AS DATE) < DATE ${quote(span.end)}`
    : `(${where}) AND CAST(ordered_at AS DATE) <= DATE '2026-06-30'`;
  oracle ??= await Oracle.open();
  const [row] = await oracle.rows(
    `SELECT coalesce(sum(amount),0) AS k_revenue, count(*) AS k_orders FROM read_csv('${file}', header = true) WHERE ${within}`,
  );
  return { k_revenue: Number(row?.k_revenue ?? 0), k_orders: Number(row?.k_orders ?? 0) };
}

async function mismatches(
  root: string,
  data: SegmentData | undefined,
  where: (key: string, state: SegmentData["states"][string]) => string,
  range: unknown = "all_time",
) {
  const problems: string[] = [];
  for (const [key, state] of Object.entries(data?.states ?? {})) {
    if (JSON.stringify(state.data.period.range) !== JSON.stringify(range))
      problems.push(`${key}: range ${JSON.stringify(state.data.period.range)}`);
    const span = windowOf(range, await newestOrder(path.join(root, "data/orders.csv")));
    if (JSON.stringify(spanOf(state)) !== JSON.stringify(span))
      problems.push(`${key}: window ${JSON.stringify(spanOf(state))} != ${JSON.stringify(span)}`);
    const want = await sql(root, where(key, state), span);
    const got = kpis(state);
    if (got.k_orders !== want.k_orders || Number(got.k_revenue) !== want.k_revenue)
      problems.push(`${key}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
  }
  return problems;
}

describe("select filter attacks", () => {
  it("offers every value of an integer, boolean and date column", async () => {
    const rows = ORDERS(120, (i) => ({
      tier: (i % 3) + 1,
      vip: i % 2 === 0,
      day: `2026-0${(i % 4) + 1}-15`,
    }));
    const b = await build(rows, {
      ints: D([{ type: "select", id: "tier", column: "tier" }]),
      bools: D([{ type: "select", id: "vip", column: "vip" }]),
      dates: D([{ type: "select", id: "day", column: "day" }]),
    });
    expect(b.code, JSON.stringify(b.report).slice(0, 2000)).toBe(0);
    const keys = (n: string) => segments(b.pages.get(n))?.selects?.[0]?.options.map((o) => o.key);
    expect({ ints: keys("ints"), bools: keys("bools"), dates: keys("dates") }).toEqual({
      ints: ["1", "2", "3"],
      bools: ["false", "true"],
      dates: ["2026-01-15", "2026-02-15", "2026-03-15", "2026-04-15"],
    });
  });

  it("keeps case and Unicode variants as separate exact options that match SQL", async () => {
    const spellings = ["Café", "Cafe\u0301", "café", "CAFÉ", "Zürich", " Café", "All"];
    const rows = ORDERS(140, (i) => ({ city: spellings[i % spellings.length] ?? null }));
    const b = await build(rows, { u: D([{ type: "select", id: "city", column: "city" }]) });
    expect(b.code, JSON.stringify(b.report).slice(0, 2000)).toBe(0);
    const data = segments(b.pages.get("u"));
    expect(new Set(data?.selects?.[0]?.options.map((o) => o.key))).toEqual(new Set(spellings));
    const problems = await mismatches(b.root, data, (_, state) => {
      const chosen = (state.select?.city ?? []).map(String);
      return chosen.length === 0 ? "TRUE" : `city = ${quote(chosen[0] ?? "")}`;
    });
    expect(problems).toEqual([]);
  });

  it("stays quiet at 16 states and warns at 17", async () => {
    const rows = ORDERS(160, (i) => ({ c15: `v${i % 15}`, c16: `v${i % 16}` }));
    const b = await build(rows, {
      q: D([{ type: "select", id: "c15", column: "c15" }]),
      w: D([{ type: "select", id: "c16", column: "c16" }]),
    });
    const ds = diagnostics(b.report).filter((d) => d.code === "HM4026");
    expect(ds.map((d) => d.message.match(/builds (\d+) states/)?.[1])).toEqual(["17"]);
  });

  it.runIf(FULL)("builds 256 states", async () => {
    const rows = ORDERS(400, (i) => ({ c127: `v${i % 127}` }));
    const ok = await build(rows, {
      ok: D([
        { type: "select", id: "c127", column: "c127" },
        { type: "segment", id: "segments", segments: ["big"] },
      ]),
    });
    expect(
      ok.code,
      JSON.stringify(diagnostics(ok.report).filter((d) => d.severity === "error")),
    ).toBe(0);
    expect(Object.keys(segments(ok.pages.get("ok"))?.states ?? {})).toHaveLength(256);
  });

  it("stops at 258 states with HM4025 and the exact count", async () => {
    const rows = ORDERS(400, (i) => ({ c128: `v${i % 128}` }));
    const stop = await build(rows, {
      stop: D([
        { type: "select", id: "c128", column: "c128" },
        { type: "segment", id: "segments", segments: ["big"] },
      ]),
    });
    const e = diagnostics(stop.report).filter((d) => d.code === "HM4025");
    expect(e.map((d) => d.message.match(/would build (\d+) filter combinations/)?.[1])).toEqual([
      "258",
    ]);
  });

  it("builds a multiple select over 33 values as 34 states instead of crashing", async () => {
    const rows = ORDERS(200, (i) => ({ c33: `v${i % 33}` }));
    const b = await build(rows, {
      m: D([{ type: "select", id: "c33", column: "c33", multiple: true }]),
    });
    expect(JSON.stringify(b.report)).not.toMatch(/Invalid array length|RangeError|HM9001/);
    expect(b.code).toBe(0);
    expect(Object.keys(segments(b.pages.get("m"))?.states ?? {})).toHaveLength(34);
  });

  it("stops a multiple select over 300 values with HM4025 quickly", async () => {
    const rows = ORDERS(400, (i) => ({ c300: `v${i % 300}` }));
    const b = await build(rows, {
      m: D([{ type: "select", id: "c300", column: "c300", multiple: true }]),
    });
    expect(diagnostics(b.report).map((d) => d.code)).toContain("HM4025");
    expect(b.ms).toBeLessThan(20_000);
  });

  it("folds region spellings to one option per region in a multiple select, against hand-written spellings", async () => {
    const spell = [
      "CA",
      "ca",
      " California ",
      "CALIFORNIA",
      "california",
      "US-CA",
      "06",
      "TX",
      "Texas",
      "texas ",
      "Atlantis",
      "atlantis",
      "PR",
      "Puerto Rico",
      null,
      "",
    ];
    const rows = ORDERS(320, (i) => ({ state: spell[i % spell.length] ?? null }));
    const truth: Record<string, string[]> = {
      California: ["CA", "ca", " California ", "CALIFORNIA", "california", "US-CA", "06"],
      Texas: ["TX", "Texas", "texas "],
      "Puerto Rico": ["PR", "Puerto Rico"],
    };
    const b = await build(rows, {
      m: D(
        [
          {
            type: "select",
            id: "state",
            column: "state",
            multiple: true,
            default: ["ca", "Texas"],
          },
        ],
        [...KPIS, { type: "map", id: "map", geo: "us-states", region: "state", value: "revenue" }],
      ),
    });
    expect(b.code, JSON.stringify(b.report).slice(0, 2000)).toBe(0);
    const problems = await mismatches(b.root, segments(b.pages.get("m")), (key) => {
      const chosen = (JSON.parse(key) as string[][])[0] ?? [];
      const values = chosen.flatMap((k) => truth[k] ?? [k]);
      return chosen.length === 0 ? "TRUE" : `state IN (${values.map(quote).join(", ")})`;
    });
    expect(problems.slice(0, 10)).toEqual([]);
    expect((b.pages.get("m") ?? "").match(/data-hm-select-value>[^<]*</)?.[0]).toBe(
      "data-hm-select-value>California, Texas<",
    );
  });

  it("refuses a select whose id is the segment filter's id", async () => {
    const rows = ORDERS(60, (i) => ({ channel: ["Email", "Paid"][i % 2] ?? null }));
    const b = await build(rows, {
      clash: D([
        { type: "select", id: "segments", column: "channel" },
        { type: "segment", id: "segments", segments: ["big"] },
      ]),
    });
    expect(
      diagnostics(b.report).filter((d) => d.severity === "error" && d.code !== "HM3001").length,
    ).toBeGreaterThan(0);
  });

  it("gives a multiple select defaulting to every value, next to a segment default, presets for All", async () => {
    const rows = ORDERS(400, (i) => ({ channel: ["Email", "Paid", null, ""][i % 4] ?? null }));
    const b = await build(rows, {
      d: D([
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_90_days", "all_time"],
          default: "all_time",
        },
        { type: "segment", id: "segments", segments: ["big"], default: ["big"] },
        {
          type: "select",
          id: "channel",
          column: "channel",
          multiple: true,
          default: ["Email", "Paid"],
        },
      ]),
    });
    expect(b.code, JSON.stringify(b.report).slice(0, 1500)).toBe(0);
    const shown = segments(b.pages.get("d"))?.states['[[],"big"]'];
    expect(shown).toBeDefined();
    const problems: string[] = [];
    const runs = [
      ["state", "all_time", shown?.data],
      ...Object.entries(shown?.periods?.presets ?? {}).map(
        ([p, d]) => [`preset ${p}`, p, d] as const,
      ),
    ] as const;
    expect(runs.length).toBeGreaterThan(2);
    for (const [label, range, data] of runs) {
      const state = { ...shown, data } as SegmentData["states"][string];
      if (JSON.stringify(data?.period.range) !== JSON.stringify(range))
        problems.push(`${label}: range ${JSON.stringify(data?.period.range)}`);
      const span = windowOf(range, await newestOrder(path.join(b.root, "data/orders.csv")));
      if (JSON.stringify(spanOf(state)) !== JSON.stringify(span))
        problems.push(
          `${label}: window ${JSON.stringify(spanOf(state))} != ${JSON.stringify(span)}`,
        );
      const want = await sql(b.root, "amount >= 250", span);
      const got = kpis(state);
      const kpi = state.data.blocks.find((x) => x.type === "kpi") as { empty?: string };
      if (kpi.empty !== undefined) {
        if (want.k_orders !== 0 || got.k_orders !== null || kpi.empty !== "no_data")
          problems.push(
            `${label}: empty ${kpi.empty} ${JSON.stringify(got)} vs ${JSON.stringify(want)}`,
          );
      } else if (got.k_orders !== want.k_orders || Number(got.k_revenue) !== want.k_revenue)
        problems.push(`${label}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
    }
    expect(problems).toEqual([]);
  });

  it("counts a multiple select over a column with no values as one choice", async () => {
    const rows = ORDERS(400, (i) => ({ empty: null, c300: `v${i % 300}` }));
    const b = await build(rows, {
      d: D([
        { type: "select", id: "empty", column: "empty", multiple: true },
        { type: "select", id: "c300", column: "c300" },
      ]),
    });
    expect(diagnostics(b.report).map((d) => d.code)).toContain("HM4025");
    expect(Object.keys(segments(b.pages.get("d"))?.states ?? {})).toHaveLength(0);
  });
});
