import { readFile } from "node:fs/promises";
import path from "node:path";
import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { matchReports } from "../../src/compiler/map-report.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { planDashboard } from "../../src/compiler/planner.js";
import { usedGeographies } from "../../src/geo/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const SPELLINGS: Record<string, string[]> = {
  CA: ["CA", "California", "california", "06", "6", "Calif."],
  TX: ["TX", "Texas", "tx", "48"],
  NY: ["NY", "New York", "new york", "36"],
  WA: ["WA", "Washington", "53"],
  DC: ["DC", "District of Columbia", "Washington DC", "11"],
  PR: ["PR", "Puerto Rico", "72"],
};
const NOT_DRAWN = ["GU", "Guam", "VI"];
const UNMATCHED = ["Narnia", "Atlantis", "-06", "-6.0", " -06 ", "+6"];
const WINDOW = "d BETWEEN DATE '2026-06-01' AND DATE '2026-06-30'";

const pad = (n: number) => String(n).padStart(2, "0");

function csv(): string {
  const rand = rng(115);
  const keys = [...Object.values(SPELLINGS).flat(), ...NOT_DRAWN, ...UNMATCHED, ""];
  const lines = ["d,state,amount,customer"];
  for (let i = 0; i < 1200; i++) {
    const month = rand() < 0.15 ? 5 : 6;
    const day = 1 + Math.floor(rand() * 30);
    const key = keys[Math.floor(rand() * keys.length)] as string;
    const amount = (Math.round(rand() * 400) / 4).toFixed(2);
    lines.push(`2026-${pad(month)}-${pad(day)},${key},${amount},c${Math.floor(rand() * 60)}`);
  }
  return lines.join("\n");
}

const ORACLE_KEYS = Object.entries(SPELLINGS)
  .flatMap(([id, keys]) => keys.map((k) => `('${k}', '${id}')`))
  .join(",");

const ORACLE: [string, string][] = [
  ["sum", "SUM(amount)"],
  ["distinct", "COUNT(DISTINCT customer)"],
  ["ratio", "SUM(amount) / COUNT(DISTINCT customer)"],
];

describe("map numbers against plain SQL", () => {
  let db: Oracle | undefined;
  let maps: Record<string, MapData> = {};

  const rows = (sql: string) => (db as Oracle).rows(sql);

  beforeAll(async () => {
    const file = csv();
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Maps",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": file,
      "metrics/revenue.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "sum",
        column: "amount",
      }),
      "metrics/customers.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "count_distinct",
        column: "customer",
      }),
      "metrics/rpc.yaml": metric({ type: "ratio", numerator: "revenue", denominator: "customers" }),
      "dashboards/m.yaml": {
        title: "Maps",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        blocks: [
          { type: "map", id: "sum", geo: "us-states", region: "state", value: "revenue" },
          { type: "map", id: "ratio", geo: "us-states", region: "state", value: "rpc" },
          { type: "map", id: "distinct", geo: "us-states", region: "state", value: "customers" },
          {
            type: "map",
            id: "switch",
            geo: "us-states",
            region: "state",
            values: ["revenue", "rpc", "customers"],
          },
        ],
      },
    });
    const out = await run(root, project, "m");
    if (out.data === undefined) throw new Error(JSON.stringify(out.diagnostics));
    maps = Object.fromEntries(
      out.data.blocks.filter((b): b is MapData => b.type === "map").map((b) => [b.id, b]),
    );
    db = await Oracle.open();
    const values = file
      .split("\n")
      .slice(1)
      .map((l) => {
        const [d, state, amount, customer] = l.split(",");
        const key = state === "" ? "NULL" : `'${state}'`;
        return `(DATE '${d}', ${key}, ${amount}, '${customer}')`;
      });
    await db.run("CREATE TABLE s (d DATE, state VARCHAR, amount DOUBLE, customer VARCHAR)");
    await db.run(`INSERT INTO s VALUES ${values.join(",")}`);
    await db.run("CREATE TABLE k (key VARCHAR, id VARCHAR)");
    await db.run(`INSERT INTO k VALUES ${ORACLE_KEYS}`);
    await db.run(
      `CREATE VIEW m AS SELECT s.*, k.id FROM s JOIN k ON s.state = k.key WHERE ${WINDOW}`,
    );
  });

  afterAll(async () => {
    db?.close();
    await removeProjects();
  });

  it.each(ORACLE)(
    "%s: every region is computed once over all of its spellings",
    async (id, expr) => {
      const map = maps[id] as MapData;
      const expected = Object.fromEntries(
        (await rows(`SELECT id, ${expr} AS v FROM m GROUP BY id`)).map((r) => [r.id, Number(r.v)]),
      );
      expect(map.regions.map((r) => r.id).sort()).toEqual(Object.keys(expected).sort());
      for (const r of map.regions)
        expect(Number(r.value), r.id).toBeCloseTo(expected[r.id] as number, 9);
    },
  );

  it.each(ORACLE)("%s: the total covers matched, drawn rows only", async (id, expr) => {
    const [total] = await rows(`SELECT ${expr} AS v FROM m`);
    expect(Number((maps[id] as MapData).total)).toBeCloseTo(Number(total?.v), 9);
  });

  it.each(ORACLE)(
    "%s: a map that switches values reads each one on its own, against SQL",
    async (id, expr) => {
      const switched = maps.switch as MapData;
      const metric = { sum: "revenue", ratio: "rpc", distinct: "customers" }[id];
      const value = switched.values?.find((v) => v.metric === metric);
      const expected = Object.fromEntries(
        (await rows(`SELECT id, ${expr} AS v FROM m GROUP BY id`)).map((r) => [r.id, Number(r.v)]),
      );
      expect(value?.regions.map((r) => r.id).sort()).toEqual(Object.keys(expected).sort());
      for (const r of value?.regions ?? [])
        expect(Number(r.value), r.id).toBeCloseTo(expected[r.id] as number, 9);
      const [total] = await rows(`SELECT ${expr} AS v FROM m`);
      expect(Number(value?.total)).toBeCloseTo(Number(total?.v), 9);
      const single = maps[id] as MapData;
      expect(value).toEqual({
        metric,
        regions: single.regions,
        total: single.total,
        additive: single.additive,
        scale: single.scale,
        window: single.window,
        match: single.match,
      });
    },
  );

  it("a map that switches values shows the first one first, with its match report", () => {
    const switched = maps.switch as MapData;
    const sum = maps.sum as MapData;
    expect(switched.values?.map((v) => v.metric)).toEqual(["revenue", "rpc", "customers"]);
    expect(switched.metric).toBe("revenue");
    expect(switched.regions).toEqual(sum.regions);
    expect(switched.scale).toEqual(sum.scale);
    expect(switched.match).toEqual(sum.match);
    expect(sum.values).toBeUndefined();
  });

  it("a distinct count is not the sum of its regions and has no shares", () => {
    const map = maps.distinct as MapData;
    const summed = map.regions.reduce((t, r) => t + Number(r.value), 0);
    expect(Number(map.total)).toBeLessThan(summed);
    expect(map.additive).toBe(false);
    expect(map.regions.every((r) => r.share === undefined)).toBe(true);
  });

  it("shares of an additive metric add up to one", () => {
    const map = maps.sum as MapData;
    expect(map.additive).toBe(true);
    expect(map.regions.reduce((t, r) => t + (r.share ?? 0), 0)).toBeCloseTo(1, 9);
  });

  it("ranks run from the highest value, ties sharing a rank", () => {
    const regions = (maps.sum as MapData).regions;
    for (const r of regions)
      expect(r.rank, r.id).toBe(
        regions.filter((o) => Number(o.value) > Number(r.value)).length + 1,
      );
  });

  it("regions without rows and regions the map does not draw are not reported", () => {
    const ids = new Set((maps.sum as MapData).regions.map((r) => r.id));
    for (const id of ["FL", "GU", "VI"]) expect(ids.has(id), id).toBe(false);
  });

  it("the match report lists every value in the window with its rows and region", async () => {
    const map = maps.sum as MapData;
    const counts = await rows(`SELECT state, COUNT(*) AS n FROM s WHERE ${WINDOW} GROUP BY state`);
    const reported = new Map(map.match.map((m) => [m.key === null ? null : String(m.key), m]));
    expect(reported.size).toBe(counts.length);
    for (const c of counts) {
      const key = c.state === null ? null : String(c.state);
      const m = reported.get(key);
      expect(m?.rows, String(key)).toBe(c.n);
      const id = Object.entries(SPELLINGS).find(([, keys]) => keys.includes(String(key)))?.[0];
      expect(m?.region, String(key)).toBe(id ?? null);
    }
  });
});

describe("map match report across sources", () => {
  afterAll(removeProjects);

  it("counts the rows of every source a ratio reads", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Sources",
        sources: {
          orders: { type: "csv", path: "orders.csv" },
          visits: { type: "csv", path: "visits.csv" },
        },
      },
      "orders.csv": ["d,state", "2026-06-02,CA", "2026-06-03,California", "2026-06-04,TX"].join(
        "\n",
      ),
      "visits.csv": [
        "d,state,n",
        "2026-06-02,CA,10",
        "2026-06-03,Atlantis,4",
        "2026-06-04,Atlantis,6",
        "2026-06-04,TX,8",
      ].join("\n"),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "orders",
        time: "d",
        aggregate: "count",
      }),
      "metrics/visits.yaml": metric({
        type: "aggregate",
        table: "visits",
        time: "d",
        aggregate: "sum",
        column: "n",
      }),
      "metrics/conversion.yaml": metric({
        type: "ratio",
        numerator: "orders",
        denominator: "visits",
      }),
      "dashboards/m.yaml": {
        title: "Sources",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        blocks: [{ type: "map", id: "c", geo: "us-states", region: "state", value: "conversion" }],
      },
    });
    const out = await run(root, project, "m");
    const map = out.data?.blocks[0] as MapData;
    const rows = Object.fromEntries(map.match.map((m) => [String(m.key), [m.rows, m.region]]));
    expect(rows).toEqual({
      CA: [2, "CA"],
      California: [1, "CA"],
      TX: [2, "TX"],
      Atlantis: [2, null],
    });
  });
});

describe("map match report for filtered and same-source metrics", () => {
  afterAll(removeProjects);

  it("counts each source row once, after the metric's own filters", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Shapes",
        sources: { o: { type: "csv", path: "o.csv" } },
      },
      "o.csv": [
        "d,shipped,state,amount,status",
        "2026-06-02,2026-06-02,CA,10,paid",
        "2026-06-03,2026-06-03,California,20,refunded",
        "2026-06-04,2026-06-04,CA,5,paid",
        "2026-06-05,2026-06-05,TX,7,paid",
        "2026-06-06,2026-06-06,Atlantis,3,refunded",
        "2026-06-07,2026-06-07,Atlantis,4,paid",
      ].join("\n"),
      "metrics/net.yaml": metric({
        type: "sql",
        table: "o",
        time: "d",
        sql: "sum(amount)",
        additive: true,
        filters: [{ column: "status", op: "eq", value: "paid" }],
      }),
      "metrics/placed.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "d",
        aggregate: "count",
      }),
      "metrics/shipped.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "shipped",
        aggregate: "count",
      }),
      "metrics/ship_rate.yaml": metric({
        type: "ratio",
        numerator: "shipped",
        denominator: "placed",
      }),
      "dashboards/m.yaml": {
        title: "Shapes",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        blocks: [
          { type: "map", id: "net", geo: "us-states", region: "state", value: "net" },
          { type: "map", id: "rate", geo: "us-states", region: "state", value: "ship_rate" },
        ],
      },
    });
    const maps = ((await run(root, project, "m")).data?.blocks ?? []) as MapData[];
    const rows = (i: number) =>
      Object.fromEntries(
        (maps[i] as MapData).match.map((m) => [String(m.key), [m.rows, m.region]]),
      );
    expect(rows(0)).toEqual({ CA: [2, "CA"], TX: [1, "TX"], Atlantis: [1, null] });
    expect(rows(1)).toEqual({
      CA: [2, "CA"],
      California: [1, "CA"],
      TX: [1, "TX"],
      Atlantis: [2, null],
    });
    let stdout = "";
    const code = await cli(["check", "--json", "--cwd", root], {
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      cwd: root,
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    const report = JSON.parse(stdout) as { diagnostics: { code: string; severity: string }[] };
    expect(report.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(code).toBe(0);
  });
});

describe("map match report across date columns of one source", () => {
  afterAll(removeProjects);

  const project = (filters: unknown[]) =>
    writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Dates",
        sources: { o: { type: "csv", path: "o.csv" } },
      },
      "o.csv": [
        "d,shipped,state,status",
        "2026-05-30,2026-06-02,CA,paid",
        "2026-06-03,,CA,paid",
        "2026-06-10,2026-07-02,California,refunded",
        "2026-06-15,2026-06-16,TX,paid",
        "2026-06-20,,Narnia,refunded",
        "2026-05-20,2026-06-05,Atlantis,refunded",
      ].join("\n"),
      "metrics/paid.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "d",
        aggregate: "count",
        filters: [{ column: "status", op: "eq", value: "paid" }],
      }),
      "metrics/shipped.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "shipped",
        aggregate: "count",
        filters: [{ column: "shipped", op: "not_null" }],
      }),
      "metrics/ship_rate.yaml": metric({
        type: "ratio",
        numerator: "shipped",
        denominator: "paid",
      }),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "d",
        aggregate: "count",
      }),
      "metrics/paid_share.yaml": metric({
        type: "ratio",
        numerator: "paid",
        denominator: "orders",
      }),
      "dashboards/m.yaml": {
        title: "Dates",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        filters,
        blocks: [
          { type: "map", id: "rate", geo: "us-states", region: "state", value: "ship_rate" },
          { type: "map", id: "paid", geo: "us-states", region: "state", value: "paid" },
          { type: "map", id: "share", geo: "us-states", region: "state", value: "paid_share" },
          {
            type: "map",
            id: "switch",
            geo: "us-states",
            region: "state",
            values: ["ship_rate", "paid"],
          },
        ],
      },
    });
  const rows = (map: MapData | undefined) =>
    Object.fromEntries((map?.match ?? []).map((m) => [String(m.key), m.rows]));

  it("counts a row when it passes an operand's filters inside that operand's own window", async () => {
    const { root, project: p } = await project([]);
    const maps = ((await run(root, p, "m")).data?.blocks ?? []) as MapData[];
    expect(rows(maps[0])).toEqual({ CA: 2, TX: 1, Atlantis: 1 });
    expect(rows(maps[1])).toEqual({ CA: 1, TX: 1 });
  });

  it("keeps the same rows for a custom range, with one or several date columns", async () => {
    const { root } = await project([
      {
        type: "period",
        id: "period",
        options: [{ to_date: "month" }, { last: 7, unit: "day" }],
        default: { to_date: "month" },
      },
    ]);
    expect((await buildProject(root)).code).toBe(0);
    const page = await readFile(path.join(root, "dist", "m", "index.html"), "utf8");
    const payload = JSON.parse(
      /<script type="application\/json" data-hm-periods>(.*?)<\/script>/s.exec(page)?.[1] ?? "{}",
    ) as PeriodData;
    const custom = payload.custom as NonNullable<PeriodData["custom"]>;
    const range = (start: string, end: string) =>
      (customRangeDashboard(custom, payload.filter, { start, end }).blocks ?? []) as MapData[];
    const june = range("2026-06-01", "2026-07-01");
    expect(rows(june[0])).toEqual({ CA: 2, TX: 1, Atlantis: 1 });
    expect(rows(june[1])).toEqual({ CA: 1, TX: 1 });
    const late = range("2026-06-04", "2026-07-01");
    expect(rows(late[0])).toEqual({ TX: 1, Atlantis: 1 });
    expect(rows(late[1])).toEqual({ TX: 1 });
    for (const maps of [june, late]) {
      expect(maps[3]?.values?.map((v) => v.regions)).toEqual([maps[0]?.regions, maps[1]?.regions]);
      expect(maps[3]?.values?.map((v) => v.scale)).toEqual([maps[0]?.scale, maps[1]?.scale]);
    }
    expect(rows(june[2])).toEqual({ CA: 1, California: 1, TX: 1, Narnia: 1 });
    expect(Object.values(custom.cubes).filter((c) => c.sets !== undefined)).toHaveLength(1);
  });
});

describe("map ranks, classes and region filters", () => {
  afterAll(removeProjects);

  const project = (filters: unknown[] = []) =>
    writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Ties",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": [
        "d,state",
        "2026-06-02,TX",
        "2026-06-03,Texas",
        "2026-06-04,48",
        "2026-06-02,CA",
        "2026-06-03,California",
        "2026-06-02,NY",
        "2026-06-05,36",
        "2026-06-06,WA",
      ].join("\n"),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "count",
      }),
      "dashboards/m.yaml": {
        title: "Ties",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        filters,
        blocks: [
          {
            type: "map",
            id: "m",
            geo: "us-states",
            region: "state",
            value: "orders",
            scale: { type: "threshold", breaks: [2, 3] },
          },
        ],
      },
    });
  const regions = async (filters?: unknown[]) => {
    const { root, project: p } = await project(filters);
    const map = (await run(root, p, "m")).data?.blocks[0] as MapData;
    return Object.fromEntries(map.regions.map((r) => [r.id, [r.value, r.rank, r.class]]));
  };

  it("tied regions share a rank and the next rank skips, and a value on a break takes the class above", async () => {
    expect(await regions()).toEqual({
      TX: [3, 1, 2],
      CA: [2, 2, 1],
      NY: [2, 2, 1],
      WA: [1, 4, 0],
    });
  });

  it("a select filter on the region column keeps every spelling of the picked region", async () => {
    const filter = { type: "select", id: "state", column: "state", multiple: true };
    expect(await regions([{ ...filter, default: ["Texas", "New York"] }])).toEqual({
      TX: [3, 1, 2],
      NY: [2, 2, 1],
    });
    expect(await regions([{ ...filter, default: ["Narnia"] }])).toEqual({});
  });

  it("keeps every spelling of the picked region in each geography when maps of two geographies share its column, in any block order", async () => {
    const us = { type: "map", id: "us", geo: "us-states", region: "state", value: "orders" };
    const world = {
      type: "map",
      id: "world",
      geo: "world-countries",
      region: "state",
      value: "orders",
    };
    const read = async (blocks: unknown[]) => {
      const { root, project: p } = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Mixed",
          sources: { s: { type: "csv", path: "s.csv" } },
        },
        "s.csv": ["d,state", "2026-06-02,CA", "2026-06-03,California", "2026-06-04,Canada"].join(
          "\n",
        ),
        "metrics/orders.yaml": metric({
          type: "aggregate",
          table: "s",
          time: "d",
          aggregate: "count",
        }),
        "dashboards/m.yaml": {
          title: "Mixed",
          period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
          filters: [{ type: "select", id: "state", column: "state", default: "CA" }],
          blocks,
        },
      });
      const maps = ((await run(root, p, "m")).data?.blocks ?? []) as MapData[];
      return Object.fromEntries(maps.map((b) => [b.id, b.regions.map((r) => [r.id, r.value])]));
    };
    const expected = { us: [["CA", 2]], world: [["CAN", 2]] };
    expect(await read([us, world])).toEqual(expected);
    expect(await read([world, us])).toEqual(expected);
  });

  it("keeps every spelling of Wales on a column both UK maps read", async () => {
    const wales = ["Wales", "wales", "Cymru", "W92000004", "GB-WLS", "WLS", "TLL", "UKL"];
    const rows = [...wales, "Scotland", "England", "London"].map(
      (r, i) => `2026-06-${String(2 + i).padStart(2, "0")},${r}`,
    );
    const map = (id: string, geo: string) => ({
      type: "map",
      id,
      geo,
      region: "uk",
      value: "orders",
    });
    const { root, project: p } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "UK",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": ["d,uk", ...rows].join("\n"),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "count",
      }),
      "dashboards/m.yaml": {
        title: "UK",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        filters: [{ type: "select", id: "uk", column: "uk", default: "Wales" }],
        blocks: [map("nations", "uk-nations"), map("regions", "uk-regions")],
      },
    });
    const maps = ((await run(root, p, "m")).data?.blocks ?? []) as MapData[];
    expect(
      Object.fromEntries(maps.map((b) => [b.id, b.regions.map((r) => [r.id, r.value])])),
    ).toEqual({
      nations: [["GB-WLS", wales.length]],
      regions: [["TLL", wales.length]],
    });
  });
});

describe("map on a page with a segment toggle", () => {
  afterAll(removeProjects);

  it("hands the engine the boundary scripts it redraws the map with", async () => {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Segments",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": [
        "d,state,channel",
        "2026-06-02,TX,web",
        "2026-06-03,CA,store",
        "2026-06-04,NY,web",
      ].join("\n"),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "count",
      }),
      "segments/web.yaml": {
        label: "Web",
        filters: [{ column: "channel", op: "eq", value: "web" }],
      },
      "dashboards/m.yaml": {
        title: "Segments",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        filters: [{ type: "segment", id: "segments", segments: ["web"] }],
        blocks: [{ type: "map", id: "m", geo: "us-states", region: "state", value: "orders" }],
      },
    });
    expect((await buildProject(root)).code).toBe(0);
    const html = await readFile(path.join(root, "dist", "m", "index.html"), "utf8");
    const tag = html.match(/<script type="application\/json" data-hm-segments[^>]*>/)?.[0] ?? "";
    const geo = tag.match(/data-hm-geo="([^"]+)"/)?.[1]?.split(" ") ?? [];
    expect(geo.length).toBeGreaterThan(0);
    for (const src of geo) {
      await expect(
        readFile(path.resolve(path.join(root, "dist", "m"), src)),
      ).resolves.toBeDefined();
    }
  });
});

describe("hatchmark check on a map block", () => {
  afterAll(removeProjects);

  it("reports why a map could not be read instead of passing", async () => {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Check",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": ["d,state,amount", "2026-06-02,CA,10"].join("\n"),
      "metrics/revenue.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "sum",
        column: "amount",
      }),
      "dashboards/wrong.yaml": {
        title: "Wrong",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        blocks: [
          { type: "map", id: "m", geo: "us-states", region: "state_typo", value: "revenue" },
        ],
      },
    });
    let stdout = "";
    const code = await cli(["check", "dashboards/wrong.yaml", "--json", "--cwd", root], {
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      cwd: root,
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    const report = JSON.parse(stdout) as { ok: boolean; diagnostics: { severity: string }[] };
    expect(code).not.toBe(0);
    expect(report.ok).toBe(false);
    expect(report.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });
});

describe("map that switches values over metrics with different windows", () => {
  afterAll(removeProjects);

  it("gives each metric its own window, empty state and panel", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Windows",
        sources: { o: { type: "csv", path: "o.csv" } },
      },
      "o.csv": [
        "booked,shipped,state",
        "2026-05-10,2026-06-02,CA",
        "2026-05-12,2026-06-03,CA",
        "2026-05-14,2026-06-04,TX",
        "2026-05-20,2026-06-05,TX",
        "2026-05-28,2026-06-06,TX",
      ].join("\n"),
      "metrics/booked.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "booked",
        aggregate: "count",
      }),
      "metrics/shipped.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "shipped",
        aggregate: "count",
      }),
      "dashboards/m.yaml": {
        title: "Windows",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        blocks: [
          {
            type: "map",
            id: "switch",
            geo: "us-states",
            region: "state",
            values: ["booked", "shipped"],
          },
          { type: "map", id: "shipped", geo: "us-states", region: "state", value: "shipped" },
        ],
      },
    });
    const out = await run(root, project, "m");
    const [switched, alone] = (out.data?.blocks ?? []) as MapData[];
    const [booked, shipped] = switched?.values ?? [];
    expect(booked?.empty).toBe("no_data");
    expect(booked?.regions).toEqual([]);
    expect(shipped?.empty).toBeUndefined();
    expect(shipped?.regions.map((r) => [r.id, r.value])).toEqual([
      ["TX", 3],
      ["CA", 2],
    ]);
    expect(shipped).toEqual({
      metric: "shipped",
      regions: alone?.regions,
      total: alone?.total,
      additive: alone?.additive,
      scale: alone?.scale,
      window: alone?.window,
      match: alone?.match,
    });
    expect(booked?.match).toEqual([]);
    expect(switched?.empty).toBe("no_data");
    expect(switched?.match).toEqual([]);
    const data = out.data as NonNullable<typeof out.data>;
    const reports = matchReports(data);
    const { block: _, ...single } = reports.find((r) => r.block === "shipped") ?? {};
    expect(reports.filter((r) => r.block === "switch")).toEqual([
      expect.objectContaining({ metric: "booked", regions: 0, entries: [] }),
      { ...single, block: "switch", metric: "shipped" },
    ]);
    const page = renderFragment(
      { ...data, blocks: [switched as MapData] },
      undefined,
      usedGeographies(data.blocks),
    );
    const panels = page.split('class="hm-grain-panel"').slice(1);
    expect(panels).toHaveLength(2);
    expect(panels[0]).toContain('class="hm-map-empty"');
    expect(panels[1]).not.toContain('class="hm-map-empty"');
    expect(panels[1]).toContain('data-hm-r="TX"');
  });
});

describe("map that switches values over metrics that end on different days", () => {
  afterAll(removeProjects);

  it("ends each panel's window and match report at its own metric's horizon", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Horizons",
        sources: { o: { type: "csv", path: "o.csv" } },
      },
      "o.csv": [
        "booked,shipped,state",
        "2026-06-02,2026-06-05,CA",
        "2026-06-10,2026-06-12,TX",
        "2026-06-04,2026-06-19,Narnia",
        "2026-06-03,2026-06-15,TX",
      ].join("\n"),
      "metrics/booked.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "booked",
        aggregate: "count",
      }),
      "metrics/shipped.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "shipped",
        aggregate: "count",
      }),
      "dashboards/m.yaml": {
        title: "Horizons",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        blocks: [
          {
            type: "map",
            id: "switch",
            geo: "us-states",
            region: "state",
            values: ["booked", "shipped"],
          },
          { type: "map", id: "booked", geo: "us-states", region: "state", value: "booked" },
          { type: "map", id: "shipped", geo: "us-states", region: "state", value: "shipped" },
        ],
      },
    });
    const out = await run(root, project, "m");
    const [switched, booked, shipped] = (out.data?.blocks ?? []) as MapData[];
    for (const [i, alone] of [booked, shipped].entries()) {
      const v = switched?.values?.[i];
      expect(v?.window).toEqual(alone?.window);
      expect(v?.regions).toEqual(alone?.regions);
      expect(v?.match).toEqual(alone?.match);
    }
    expect(switched?.values?.[0]?.window).not.toEqual(switched?.values?.[1]?.window);
    expect(switched?.values?.[1]?.match.some((m) => m.key === "Narnia")).toBe(true);
    const keys = (m: MapData) => Object.keys(m).filter((k) => k !== "values");
    expect(keys(switched as MapData)).toEqual(keys(booked as MapData));
    const data = out.data as NonNullable<typeof out.data>;
    const page = renderFragment(
      { ...data, blocks: [switched as MapData] },
      undefined,
      usedGeographies(data.blocks),
    );
    const panels = page.split('class="hm-grain-panel"').slice(1);
    expect(panels[1]).toContain("Not on the map: 1 row with Narnia");
  });
});

describe("map that switches values over metrics on different sources", () => {
  let oracle: Oracle;
  beforeAll(async () => {
    oracle = await Oracle.open();
  });
  afterAll(async () => {
    oracle.close();
    await removeProjects();
  });

  it.each([[["booked", "shipped"]], [["shipped", "booked"]]])(
    "reports each metric's own rows and warnings with values %j",
    async (values) => {
      const { root, project } = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Sources",
          sources: {
            events: { type: "csv", path: "events.csv" },
            shipments: { type: "csv", path: "shipments.csv" },
          },
        },
        "events.csv": ["booked,state,amount", "2026-06-04,CA,2", "2026-06-08,Narnia,7"].join("\n"),
        "shipments.csv": ["shipped,state,amount", "2026-06-17,TX,3", "2026-06-19,Narnia,4"].join(
          "\n",
        ),
        "metrics/booked.yaml": metric({
          type: "aggregate",
          table: "events",
          time: "booked",
          aggregate: "sum",
          column: "amount",
        }),
        "metrics/shipped.yaml": metric({
          type: "aggregate",
          table: "shipments",
          time: "shipped",
          aggregate: "sum",
          column: "amount",
        }),
        "dashboards/m.yaml": {
          title: "Sources",
          period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
          blocks: [{ type: "map", id: "switch", geo: "us-states", region: "state", values }],
        },
      });
      const out = await run(root, project, "m");
      const reports = matchReports(out.data as NonNullable<typeof out.data>);
      expect(reports.map((r) => r.metric)).toEqual(values);
      for (const report of reports) {
        const file = path.join(root, report.metric === "booked" ? "events.csv" : "shipments.csv");
        const [want] = await oracle.rows(
          `SELECT CAST(count(*) AS DOUBLE) AS total, CAST(count(*) FILTER (WHERE state NOT IN ('CA', 'TX')) AS DOUBLE) AS unmatched, CAST(count(DISTINCT state) FILTER (WHERE state IN ('CA', 'TX')) AS DOUBLE) AS regions FROM read_csv('${file}')`,
        );
        expect(report.rows.total, report.metric).toBe(Number(want?.total));
        expect(report.rows.unmatched, report.metric).toBe(Number(want?.unmatched));
        expect(report.regions, report.metric).toBe(Number(want?.regions));
      }
      const warned = out.diagnostics.filter((d) => d.code === "HM5041").map((d) => d.message);
      expect(warned).toEqual(
        values.map((v) => expect.stringContaining(`map "switch" (${v}) leaves out 1 row: 1 value`)),
      );
    },
  );
});

describe("map over a custom range past one source's last date", () => {
  afterAll(removeProjects);

  it("shows no value past that source's horizon and keeps the other source's numbers", async () => {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Horizons",
        sources: {
          events: { type: "csv", path: "events.csv" },
          shipments: { type: "csv", path: "shipments.csv" },
        },
      },
      "events.csv": ["booked,state,amount", "2026-06-04,CA,2", "2026-06-08,TX,7"].join("\n"),
      "shipments.csv": ["shipped,state,amount", "2026-06-10,TX,3", "2026-06-19,CA,4"].join("\n"),
      "metrics/booked.yaml": metric({
        type: "aggregate",
        table: "events",
        time: "booked",
        aggregate: "sum",
        column: "amount",
      }),
      "metrics/shipped.yaml": metric({
        type: "aggregate",
        table: "shipments",
        time: "shipped",
        aggregate: "sum",
        column: "amount",
      }),
      "dashboards/m.yaml": {
        title: "Horizons",
        period: { asOf: "latest_data", range: "month_to_date", compare: "none" },
        filters: [
          {
            type: "period",
            id: "period",
            options: [{ to_date: "month" }, { last: 7, unit: "day" }],
            default: { to_date: "month" },
          },
        ],
        blocks: [
          { type: "map", id: "booked", geo: "us-states", region: "state", value: "booked" },
          { type: "map", id: "shipped", geo: "us-states", region: "state", value: "shipped" },
        ],
      },
    });
    expect((await buildProject(root)).code).toBe(0);
    const page = await readFile(path.join(root, "dist", "m", "index.html"), "utf8");
    const payload = JSON.parse(
      /<script type="application\/json" data-hm-periods>(.*?)<\/script>/s.exec(page)?.[1] ?? "{}",
    ) as PeriodData;
    const custom = payload.custom as NonNullable<PeriodData["custom"]>;
    const range = (start: string, end: string) =>
      (customRangeDashboard(custom, payload.filter, { start, end }).blocks ?? []) as MapData[];
    const [booked, shipped] = range("2026-06-12", "2026-06-20");
    expect(booked).toMatchObject({ regions: [], total: null, empty: "no_data" });
    expect(shipped?.total).toBe(4);
    expect(shipped?.regions.map((r) => [r.id, r.value])).toEqual([["CA", 4]]);
    const [gap] = range("2026-06-05", "2026-06-07");
    expect(gap?.total).toBe(0);
    expect(gap?.empty).toBeUndefined();
  });
});

describe("map that switches values over metrics on one source and date", () => {
  afterAll(removeProjects);

  it("reads them in one measure query", async () => {
    const { project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Shared",
        sources: { o: { type: "csv", path: "o.csv" } },
      },
      "o.csv": ["booked,state,amount", "2026-06-04,CA,2", "2026-06-08,TX,7"].join("\n"),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "booked",
        aggregate: "count",
      }),
      "metrics/amount.yaml": metric({
        type: "aggregate",
        table: "o",
        time: "booked",
        aggregate: "sum",
        column: "amount",
      }),
      "dashboards/m.yaml": {
        title: "Shared",
        period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
        blocks: [
          {
            type: "map",
            id: "switch",
            geo: "us-states",
            region: "state",
            values: ["orders", "amount"],
          },
        ],
      },
    });
    const { plan } = planDashboard(project, "m");
    const block = plan?.blocks.find((b) => b.blockId === "switch");
    const ids = Object.values(block?.measures ?? {}).map((m) =>
      m.op === "ref" ? m.queryId : m.op,
    );
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });
});

describe("HM5045 on a symbol map whose landing view is positive", () => {
  afterAll(removeProjects);

  const build = async (filters: unknown[]) => {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Signed",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": [
        "d,state,channel,tier,amount",
        "2026-06-01,WA,web,priority,-10",
        "2026-06-01,WA,store,priority,20",
        "2026-06-15,WA,web,priority,5",
        "2026-06-15,WA,store,priority,8",
        "2026-06-25,WA,web,priority,-10",
        "2026-06-10,CA,store,basic,40",
      ].join("\n"),
      "metrics/net.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "sum",
        column: "amount",
      }),
      "segments/priority.yaml": {
        label: "Priority",
        filters: [{ column: "tier", op: "eq", value: "priority" }],
      },
      "dashboards/m.yaml": {
        title: "Signed",
        period: { asOf: "2026-06-28", range: "month_to_date", compare: "none" },
        filters,
        blocks: [
          { type: "map", id: "filled", geo: "us-states", region: "state", value: "net" },
          {
            type: "map",
            id: "sym",
            geo: "us-states",
            region: "state",
            value: "net",
            shape: "symbols",
          },
        ],
      },
    });
    const { report } = await buildProject(root);
    return ((report as { diagnostics: { code: string; message: string }[] }).diagnostics ?? [])
      .filter((d) => d.code === "HM5045")
      .map((d) => d.message);
  };

  it("stays quiet when no built view has a negative value", async () => {
    expect(await build([])).toEqual([]);
  });

  it("names a region negative only in a select and segment state", async () => {
    const found = await build([
      { type: "select", id: "channel", column: "channel" },
      { type: "segment", id: "segments", segments: ["priority"] },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /map "sym".*negative in 1 region in at least one period or filter choice/,
    );
  });

  it("names a region negative only in a period preset", async () => {
    const found = await build([
      {
        type: "period",
        id: "period",
        options: [{ to_date: "month" }, { last: 7, unit: "day" }],
        default: { to_date: "month" },
      },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /map "sym".*negative in 1 region in at least one period or filter choice/,
    );
  });

  it("names a region negative on the landing view without the period or filter qualifier", async () => {
    const found = await build([
      {
        type: "period",
        id: "period",
        options: [{ to_date: "month" }, { last: 7, unit: "day" }],
        default: { last: 7, unit: "day" },
      },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/map "sym".*negative in 1 region: Washington/);
  });
});
describe("HM5046 on a threshold map whose breaks miss a view's values", () => {
  afterAll(removeProjects);

  const build = async (scale: unknown, filters: unknown[]) => {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Breaks",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": [
        "d,state,channel,amount",
        "2026-06-01,WA,web,2",
        "2026-06-01,WA,store,23",
        "2026-06-02,CA,web,3",
        "2026-06-02,CA,store,32",
        "2026-06-03,OR,web,1",
        "2026-06-03,OR,store,14",
        "2026-06-04,TX,web,4",
        "2026-06-04,TX,store,8",
      ].join("\n"),
      "metrics/amount.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "sum",
        column: "amount",
      }),
      "dashboards/m.yaml": {
        title: "Breaks",
        period: { asOf: "2026-06-28", range: "month_to_date", compare: "none" },
        filters,
        blocks: [
          { type: "map", id: "fixed", geo: "us-states", region: "state", value: "amount", scale },
        ],
      },
    });
    const { report } = await buildProject(root);
    return ((report as { diagnostics: { code: string; message: string }[] }).diagnostics ?? [])
      .filter((d) => d.code === "HM5046")
      .map((d) => d.message);
  };

  const channel = { type: "select", id: "channel", column: "channel" };
  const state = { type: "select", id: "state", column: "state" };
  const threshold = { type: "threshold", breaks: [10, 20, 30] };

  it("stays quiet when every view spreads over the breaks", async () => {
    expect(await build(threshold, [])).toEqual([]);
  });

  it("names a select choice whose values all fall below the lowest break", async () => {
    const found = await build(threshold, [channel]);
    expect(found).toEqual([
      'map "fixed" colours "amount" on fixed breaks that miss its values in 1 period or filter choice (for example Channel: web): every region with a value falls below the lowest break, 10 (values from 1 to 4), so the map shows one colour there',
    ]);
  });

  it("names the landing view when it is the one that misses", async () => {
    const found = await build({ type: "threshold", breaks: [100, 200] }, []);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /in the landing view: every region with a value falls below the lowest break, 100/,
    );
  });

  it("names a view whose values all sit at or above the highest break", async () => {
    const found = await build({ type: "threshold", breaks: [0.5, 1] }, []);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/is at or above the highest break, 1 \(values from 12 to 35\)/);
  });

  it("stays quiet when a view's values share a class between two breaks", async () => {
    expect(await build({ type: "threshold", breaks: [0.5, 100] }, [channel])).toEqual([]);
  });

  it("stays quiet when a choice leaves a single region", async () => {
    expect(await build({ type: "threshold", breaks: [10, 20] }, [state])).toEqual([]);
  });

  it("stays quiet on a quantile scale, which follows each choice", async () => {
    expect(await build({ type: "quantile" }, [channel])).toEqual([]);
  });
});
describe("HM5046 view counting and precision", () => {
  afterAll(removeProjects);

  const near = ["CA,web,1.499", "NY,web,1.4999", "CA,store,5", "NY,store,20"];
  const build = async (breaks: number[], filters: unknown[], rows = near) => {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Near",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": [
        "d,state,channel,v",
        ...rows.map((r) => (/^\d{4}-/.test(r) ? r : `2026-06-25,${r}`)),
      ].join("\n"),
      "segments/online.yaml": {
        label: "Online only",
        filters: [{ column: "channel", op: "eq", value: "web" }],
      },
      "metrics/amount.yaml": metric({
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "sum",
        column: "v",
      }),
      "dashboards/m.yaml": {
        title: "Near",
        period: { asOf: "2026-06-28", range: "last_30_days", compare: "none" },
        filters,
        blocks: [
          {
            type: "map",
            id: "fixed",
            geo: "us-states",
            region: "state",
            value: "amount",
            scale: { type: "threshold", breaks },
          },
        ],
      },
    });
    const { report } = await buildProject(root);
    return ((report as { diagnostics: { code: string; message: string }[] }).diagnostics ?? [])
      .filter((d) => d.code === "HM5046")
      .map((d) => d.message);
  };

  const period = (custom: boolean) => ({
    type: "period",
    id: "period",
    options: ["last_30_days"],
    default: "last_30_days",
    custom,
  });
  const channel = { type: "select", id: "channel", column: "channel" };

  it.each([true, false])("counts a choice once when custom periods are %s", async (custom) => {
    const found = await build([3, 10], [period(custom), channel]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      / in 1 period or filter choice \(for example Channel: web; Last 30 days\): /,
    );
  });

  it.each([
    ["an implicit all", {}],
    ["a default naming every option", { default: ["store", "web"] }],
  ])("counts the landing view once under a multiple select with %s", async (_, extra) => {
    const found = await build([30, 100], [{ ...channel, multiple: true, ...extra }]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      / in the landing view and 2 more period or filter choices \(for example Channel: store\): /,
    );
  });

  it("names a select cleared to all when the landing view has a value chosen", async () => {
    const found = await build(
      [3, 10],
      [{ ...channel, default: "web" }],
      ["CA,web,4", "NY,web,12", "CA,store,12", "NY,store,4"],
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/ in 1 period or filter choice \(for example Channel: All\): /);
  });

  it("names a fixed-date preset by the dates its control shows", async () => {
    const found = await build(
      [3, 10],
      [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", { start: "2026-06-25", end: "2026-06-26" }],
          default: "last_30_days",
        },
      ],
      ["2026-06-24,CA,web,4", "2026-06-24,NY,web,12", "2026-06-25,CA,web,1", "2026-06-25,NY,web,1"],
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/\(for example Jun 25, 2026\): /);
  });

  it("names a segment by its label", async () => {
    const found = await build(
      [3, 10],
      [{ type: "segment", id: "segments", segments: ["online"] }],
      ["CA,web,1", "NY,web,2", "CA,store,12", "NY,store,4"],
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/\(for example [^)]*: Online only\): /);
  });

  it("keeps a multiple select's values apart from the period in the example", async () => {
    const found = await build(
      [3, 10, 30],
      [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_7_days"],
          default: "last_30_days",
        },
        { ...channel, multiple: true, default: ["web", "app"] },
      ],
      [
        "2026-06-10,CA,web,10",
        "2026-06-10,NY,app,20",
        "2026-06-25,CA,web,1",
        "2026-06-25,NY,app,1",
        "2026-06-25,CA,store,12",
        "2026-06-25,NY,store,4",
      ],
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/\(for example Channel: (web, app|app, web); Last 7 days\): /);
  });

  it("prints values next to the largest finite number as they are, not as Infinity", async () => {
    const found = await build(
      [1, 2],
      [],
      ["CA,store,1.797693134862315e308", "NY,store,1.79769313486e308"],
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/values from 1\.79769313486e\+308 to 1\.79769313486231e\+308\)/);
    expect(found[0]).not.toMatch(/Infinity/);
  });

  it("prints the break and values precisely enough to keep them below it", async () => {
    const found = await build([1.5, 10], [{ ...channel, default: "web" }]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /in the landing view: every region with a value falls below the lowest break, 1\.5 \(values from 1\.499 to 1\.4999\)/,
    );
  });
});
