import path from "node:path";
import { renderDashboardPage } from "@hatchmark/render/index.js";
import { periodCaption, periodText } from "@hatchmark/render/period.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { KpiData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const HOUR = 3_600_000;
function rows(from: string, to: string): string {
  const out: string[] = [];
  for (let t = Date.parse(from); t < Date.parse(to); t += HOUR) {
    const h = Math.floor(t / HOUR);
    out.push(
      `${new Date(t).toISOString()},${((h * 7919) % 1000) + 1},${["East", "West", "North"][h % 3]}`,
    );
  }
  out.push(`${to},5000,East`);
  return `at,v,region\n${out.join("\n")}\n`;
}

async function build(
  tz: string,
  files: Record<string, string>,
  period: unknown,
  blocks: unknown[],
) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "review",
      timezone: tz,
      sources: Object.fromEntries(
        Object.keys(files).map((n) => [n, { type: "csv", path: `${n}.csv` }]),
      ),
    },
    ...Object.fromEntries(Object.entries(files).map(([n, t]) => [`${n}.csv`, t])),
    ...Object.fromEntries(
      Object.keys(files).map((n) => [
        `metrics/${n}.yaml`,
        metric({ type: "aggregate", table: n, aggregate: "sum", column: "v", time: "at" }),
      ]),
    ),
    "dashboards/d.yaml": { title: "D", period, blocks },
  });
  const { data } = await run(fixture.root, fixture.project, "d");
  const block = <T>(id: string) => data?.blocks.find((b) => b.id === id) as T;
  return { data, block, root: fixture.root };
}

type Line = {
  axis: { buckets: string[]; window: { start: string; end: string; endAt?: string } };
  series: { metric: string; values: (number | null)[] }[];
};
const total = (values: (number | null)[]) => values.reduce<number>((s, v) => s + (v ?? 0), 0);

describe("period windows across blocks (RFC 0001 section 6.4)", () => {
  it("a source that ends inside the last complete month still draws its days on the line", async () => {
    const tz = "America/New_York";
    const { block, root } = await build(
      tz,
      {
        orders: rows("2026-05-01T00:00:00Z", "2026-10-31T22:54:00Z"),
        sessions: rows("2026-05-01T00:00:00Z", "2026-09-15T16:00:00Z"),
      },
      { asOf: "latest_data", range: "last_complete_month", compare: "previous_period" },
      [{ type: "line", id: "l", metrics: ["orders", "sessions"], grain: "day" }],
    );
    const line = block<Line>("l");
    const sessions = line.series.find((s) => s.metric === "sessions")?.values ?? [];
    const sql = await oracle.rows(`
      SELECT CAST(CAST(timezone('${tz}', CAST("at" AS TIMESTAMPTZ)) AS DATE) AS VARCHAR) AS d, sum(v) AS v
      FROM read_csv('${path.join(root, "sessions.csv")}')
      GROUP BY 1 HAVING d >= '2026-09-01' AND d < '2026-09-15' ORDER BY 1`);
    expect(line.axis.buckets.slice(0, 14)).toEqual(sql.map((r) => r.d));
    expect(sessions.slice(0, 14)).toEqual(sql.map((r) => Number(r.v)));
  });

  it("an explicit range ends the KPI, the line and the period on the same day", async () => {
    const { data, block } = await build(
      "America/New_York",
      { orders: rows("2026-08-01T00:00:00Z", "2026-10-31T22:54:00Z") },
      {
        asOf: "latest_data",
        range: { start: "2026-10-01", end: "2026-11-01" },
        compare: "previous_period",
      },
      [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "line", id: "l", metrics: ["orders"], grain: "day" },
      ],
    );
    const k = block<KpiData>("k");
    const line = block<Line>("l");
    expect(line.axis.window.end).toBe(k.current?.end);
    expect(total(line.series[0]?.values ?? [])).toBe(k.value);
    expect(data?.period.current?.end).toBe(k.current?.end);
  });

  it("a rolling window's comparison in the period text is the one the KPI reads", async () => {
    const { data, block } = await build(
      "America/New_York",
      { orders: rows("2025-06-01T00:00:00Z", "2026-03-31T03:00:00Z") },
      { asOf: "latest_data", range: { last: 3, unit: "month" }, compare: "previous_period" },
      [{ type: "kpi", id: "k", metric: "orders" }],
    );
    const k = block<KpiData>("k");
    expect(k.previous?.end).toBe(data?.period.previous?.end);
  });

  it("a last complete month is whole when the horizon falls in a repeated midnight hour", async () => {
    const { data, block } = await build(
      "America/Havana",
      { orders: rows("2026-08-01T00:00:00Z", "2026-11-01T04:30:00Z") },
      { asOf: "latest_data", range: "last_complete_month", compare: "previous_period" },
      [{ type: "kpi", id: "k", metric: "orders" }],
    );
    const k = block<KpiData>("k");
    expect(k.current?.endAt).toBeUndefined();
    expect(k.current).toEqual(data?.period.current);
  });
});

describe("a lagging source and a repeated midnight", () => {
  it("a last complete month cut short by its source compares like for like", async () => {
    const tz = "America/New_York";
    const { block, root } = await build(
      tz,
      {
        orders: rows("2026-05-01T00:00:00Z", "2026-10-31T22:54:00Z"),
        sessions: rows("2026-05-01T00:00:00Z", "2026-09-15T16:00:00Z"),
      },
      { asOf: "latest_data", range: "last_complete_month", compare: "previous_period" },
      [
        { type: "kpi", id: "o", metric: "orders" },
        { type: "kpi", id: "k", metric: "sessions" },
      ],
    );
    const file = path.join(root, "sessions.csv");
    const total = async (from: string, to: string) =>
      Number(
        (
          await oracle.rows(
            `SELECT coalesce(sum(v), 0) AS v FROM read_csv('${file}') WHERE CAST("at" AS TIMESTAMPTZ) >= TIMESTAMPTZ '${from}' AND CAST("at" AS TIMESTAMPTZ) < TIMESTAMPTZ '${to}'`,
          )
        )[0]?.v,
      );
    const k = block<KpiData>("k");
    expect(k.value).toBe(await total("2026-09-01T04:00:00Z", "2026-09-15T16:00:00.000001Z"));
    expect(k.previousValue).toBe(
      await total("2026-08-01T04:00:00Z", "2026-08-15T16:00:00.000001Z"),
    );
  });

  it("a month to date read inside the first of two midnight hours counts that hour, as the day chart does", async () => {
    const orders = rows("2026-08-01T00:00:00Z", "2026-11-01T04:30:00Z");
    const { data, block } = await build(
      "America/Havana",
      { orders },
      { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
      [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "line", id: "l", metrics: ["orders"], grain: "day" },
      ],
    );
    const [sql] = await oracle.rows(
      `SELECT sum(v) AS v FROM (VALUES ${orders
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.split(","))
        .map(([at, v]) => `(TIMESTAMPTZ '${at}', ${v})`)
        .join(
          ", ",
        )}) t(ts, v) WHERE CAST(timezone('America/Havana', ts) AS DATE) = DATE '2026-11-01'`,
    );
    const k = block<KpiData>("k");
    expect(k.value).toBe(Number(sql?.v));
    expect(k.current).toEqual({
      start: "2026-11-01",
      end: "2026-11-02",
      endAt: "2026-11-01T00:30:00.000001",
    });
    expect(block<Line>("l").series[0]?.values.at(-1)).toBe(k.value);
    expect(data?.period.current).toMatchObject({ start: "2026-11-01", end: "2026-11-02" });
  });

  it("a lagging source's KPI says how many days behind it is, not in progress", async () => {
    const { data, block } = await build(
      "America/New_York",
      {
        orders: rows("2026-05-01T00:00:00Z", "2026-10-31T22:54:00Z"),
        sessions: rows("2026-05-01T00:00:00Z", "2026-09-15T16:00:00Z"),
      },
      { asOf: "latest_data", range: "last_complete_month", compare: "previous_period" },
      [
        { type: "kpi", id: "o", metric: "orders" },
        { type: "kpi", id: "k", metric: "sessions" },
      ],
    );
    expect(block<KpiData>("k").current).toEqual({
      start: "2026-09-01",
      end: "2026-09-16",
      endAt: "2026-09-15T12:00:00.000001",
    });
    if (data === undefined) throw new Error("no dashboard data");
    const html = renderDashboardPage(data, { assets: { runtime: "hatchmark.js", fonts: {} } });
    const notes = [...html.matchAll(/class="hm-kpi-note">([^<]*)</g)].map((m) => m[1]);
    expect(notes[1]).toMatch(/data through Sep 15, 2026, 12:00\sPM \u00B7 15 days behind$/);
    expect(notes[1]).not.toMatch(/in progress/);
  });
});

describe("period text when the data ends before the window starts", () => {
  for (const range of [
    "month_to_date",
    "last_7_days",
    { start: "2026-10-25", end: "2026-11-01" },
  ] as const) {
    it(`names a real range for ${JSON.stringify(range)} with a fixed as-of after the data`, async () => {
      const { data } = await build(
        "America/New_York",
        { orders: rows("2026-08-01T00:00:00Z", "2026-10-20T22:54:00Z") },
        {
          asOf: range === "month_to_date" ? "2026-11-03" : "2026-10-31",
          range,
          compare: "previous_period",
        },
        [{ type: "kpi", id: "k", metric: "orders" }],
      );
      const caption = data ? periodCaption(data) : "";
      const reversed = [...caption.matchAll(/([A-Z][a-z]{2}) (\d{1,2}) – (\d{1,2}),/g)].filter(
        ([, , a, b]) => Number(b) < Number(a),
      );
      const crossMonth = /Nov 1 – Oct 31/.test(caption);
      expect({ caption, reversed: reversed.length, crossMonth }).toMatchObject({
        reversed: 0,
        crossMonth: false,
      });
    });
  }
});

describe("the period control names a real range when the data ends before it", () => {
  it("labels every preset with its requested dates, never a reversed range", async () => {
    const fixture = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "review",
        timezone: "America/New_York",
        sources: { orders: { type: "csv", path: "orders.csv" } },
      },
      "orders.csv": rows("2026-08-01T00:00:00Z", "2026-10-20T22:54:00Z"),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "v",
        time: "at",
      }),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "2026-10-31", range: "last_7_days", compare: "previous_period" },
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_7_days", "last_30_days", "month_to_date"],
            default: "last_7_days",
          },
        ],
        blocks: [{ type: "kpi", id: "k", metric: "orders" }],
      },
    });
    const { data } = await run(fixture.root, fixture.project, "d");
    const filter = data?.periodFilter as
      | { options: { key: string; current?: { start: string; end: string } }[] }
      | undefined;
    const spans = (filter?.options ?? []).map((o) => [o.key, o.current]);
    const reversed = spans.filter(
      ([, c]) =>
        c !== undefined &&
        (c as { start: string; end: string }).end <= (c as { start: string; end: string }).start,
    );
    expect({
      spans,
      caption: data ? periodCaption(data) : "",
      text: data?.periodFilter ? periodText(data.periodFilter, data.locale) : undefined,
    }).toMatchObject({});
    expect(reversed).toEqual([]);
    expect(spans.find(([key]) => key === "last_7_days")?.[1]).toEqual({
      start: "2026-10-25",
      end: "2026-11-01",
    });
  });
});

it("an explicit monthly series marks its partial month at the whole-day cutoff", async () => {
  const { block } = await build(
    "America/New_York",
    { orders: rows("2026-08-01T00:00:00Z", "2026-10-31T22:54:00Z") },
    { asOf: "latest_data", range: { start: "2026-09-01", end: "2026-11-01" }, compare: "none" },
    [
      { type: "kpi", id: "k", metric: "orders" },
      { type: "line", id: "l", metrics: ["orders"], grain: "month" },
    ],
  );
  const line = block<
    Line & { series: { partial?: { index: number; through: string; elapsed: number }[] }[] }
  >("l");
  const k = block<KpiData>("k");
  expect(line.series[0]?.partial?.[0]?.through).toBe("2026-10-31T00:00:00");
  expect(total(line.series[0]?.values ?? [])).toBe(k.value);
});
