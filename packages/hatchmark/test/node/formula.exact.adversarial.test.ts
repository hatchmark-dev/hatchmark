import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  crossKey,
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type LineData,
  type SegmentData,
  type TableData,
} from "../../src/compiler/index.js";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { nodeMcpHost } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });
type Value = number | null;

const P = 9007199254740992n;
const ROWS: string[] = [];
const REGIONS = ["West", "East", "South", "North"];
let s = 7;
const r = () => {
  s = (Math.imul(s, 1103515245) + 12345) >>> 0;
  return s;
};
for (let day = 0; day < 59; day++) {
  for (const region of REGIONS) {
    if (r() % 3 === 0) continue;
    const seg = r() % 2 === 0 ? "gold" : "silver";
    const a = P + BigInt(r() % 7) - 3n;
    const b = P + BigInt(r() % 7) - 3n;
    const c = (9007199254740n + BigInt(r() % 100)) * 1000n + BigInt(r() % 1000);
    const d = (9007199254740n + BigInt(r() % 100)) * 1000n + BigInt(r() % 1000);
    const e = (9007199254740n + BigInt(r() % 100)) * 1000n + BigInt(r() % 1000);
    const ts = new Date(Date.UTC(2026, 0, 1) + day * 86_400_000 + (r() % 24) * 3_600_000)
      .toISOString()
      .replace("T", " ")
      .replace(".000Z", "");
    ROWS.push(
      "(TIMESTAMP '" +
        ts +
        "', '" +
        region +
        "', '" +
        seg +
        "', " +
        a +
        ", " +
        (r() % 5 === 0 ? "NULL" : b) +
        ", " +
        c +
        "::DECIMAL(18,0) / 1000, " +
        d +
        "::DECIMAL(18,0) / 1000, " +
        e +
        "::DECIMAL(18,0) / 1000)",
    );
  }
}
ROWS.push("(TIMESTAMP '2026-03-04 12:00:00', 'West', 'gold', 0, 0, 0, 0, 0)");

const FORMULAS: Record<string, [string, string]> = {
  qdiff: ["qa - qb", "sa - sb"],
  qmix: ["(qa - qb) * 2 + 1", "(sa - sb) * 2 + 1"],
  qneg: ["-qa + qb", "-sa + sb"],
  ddiff: ["dc - dd", "sc - sd"],
  dchain: ["(dc + 0.001) - dc + (dd - de)", "(sc + 0.001) - sc + (sd - se)"],
  dminmax: ["max(dc, dd) - min(dc, dd)", "greatest(sc, sd) - least(sc, sd)"],
  dabs: ["abs(dd - dc)", "abs(sd - sc)"],
  dcoal: ["coalesce(qb, 0) - qa", "coalesce(sb, 0) - sa"],
  dprod: ["(dc - dd) * 1000", "(sc - sd) * 1000"],
  xsrc: ["dc - ex", "sc - sx"],
};
const NAMES = Object.keys(FORMULAS);
const agg = (table: string, column: string) =>
  metric({ type: "aggregate", table, time: "ts", aggregate: "sum", column });

let root = "";
let project: Project;
let oracle: Oracle;

beforeAll(async () => {
  oracle = await Oracle.open();
  const w = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Exact",
      timezone: "UTC",
      sources: {
        t: { type: "parquet", path: "data/t.parquet" },
        x: { type: "parquet", path: "data/x.parquet" },
      },
      query: { columns: { t: ["region", "seg"], x: ["region", "seg"] } },
    },
    "data/keep.txt": "x",
    "segments/gold.yaml": { label: "Gold", filters: [{ column: "seg", op: "eq", value: "gold" }] },
    "metrics/qa.yaml": agg("t", "a"),
    "metrics/qb.yaml": agg("t", "b"),
    "metrics/dc.yaml": agg("t", "c"),
    "metrics/dd.yaml": agg("t", "d"),
    "metrics/de.yaml": agg("t", "e"),
    "metrics/ex.yaml": agg("x", "e"),
    ...Object.fromEntries(
      NAMES.map((n) => [
        "metrics/" + n + ".yaml",
        metric({ label: n, type: "formula", expr: FORMULAS[n]![0] }),
      ]),
    ),
    "dashboards/main.yaml": {
      title: "Main",
      period: { asOf: "2026-03-05", range: { last_complete: "month" }, compare: "previous_period" },
      filters: [
        {
          type: "period",
          id: "period",
          options: [{ last_complete: "month" }, "last_12_months"],
          default: { last_complete: "month" },
          custom: true,
        },
        { type: "segment", id: "aud", label: "Aud", segments: ["gold"] },
      ],
      blocks: [
        ...NAMES.map((n) => ({ type: "kpi", id: "k_" + n, metric: n })),
        { type: "bar_list", id: "by_region", metric: "qa", by: "region" },
        {
          type: "table",
          id: "t3",
          by: ["region"],
          metrics: ["qa", "qb", "dc", "dd"],
          limit: 2,
          other: true,
        },
        { type: "line", id: "trend", metrics: ["qdiff", "ddiff"], grain: "week" },
        { type: "table", id: "t", by: ["region"], metrics: NAMES, limit: 2, other: true },
        {
          type: "table",
          id: "t2",
          by: ["seg", "region"],
          metrics: ["qdiff", "ddiff", "dchain"],
          subtotals: true,
          limit: 1,
          other: true,
        },
      ],
    },
  });
  root = w.root;
  await oracle.run(
    "CREATE TABLE t (ts TIMESTAMP, region VARCHAR, seg VARCHAR, a BIGINT, b BIGINT, c DECIMAL(18,3), d DECIMAL(18,3), e DECIMAL(18,3))",
  );
  await oracle.run("INSERT INTO t VALUES " + ROWS.join(","));
  await oracle.run(
    "COPY (SELECT ts, region, seg, a, b, c, d, e FROM t) TO '" +
      path.join(root, "data/t.parquet") +
      "' (FORMAT parquet)",
  );
  await oracle.run(
    "COPY (SELECT ts, region, seg, e FROM t WHERE region <> 'North') TO '" +
      path.join(root, "data/x.parquet") +
      "' (FORMAT parquet)",
  );
  const { loadAt } = await import("./fixture.js");
  project = (await loadAt(root)).project;
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const lit = (v: unknown) => (v === null ? "NULL" : "'" + String(v) + "'");
async function want(
  start: string,
  end: string,
  where: string,
  endAt?: string,
): Promise<Record<string, Value>> {
  const win =
    "ts >= TIMESTAMP '" +
    start +
    "' AND ts < TIMESTAMP '" +
    end +
    "'" +
    (endAt ? " AND ts <= TIMESTAMP '" + endAt.replace("Z", "") + "'" : "") +
    " AND " +
    where;
  const base =
    "SELECT coalesce(sum(a::HUGEINT),0) sa, coalesce(sum(b::HUGEINT),0) sb, coalesce(sum(c),0) sc, coalesce(sum(d),0) sd, coalesce(sum(e),0) se, (SELECT coalesce(sum(e),0) FROM t WHERE region <> 'North' AND " +
    win +
    ") sx FROM t WHERE " +
    win;
  const sel = [
    ...NAMES.map((n) => "(" + FORMULAS[n]![1] + ")::DOUBLE AS " + n),
    "sa::DOUBLE qa",
    "sb::DOUBLE qb",
    "sc::DOUBLE dc",
    "sd::DOUBLE dd",
  ].join(", ");
  const [row] = await oracle.rows("SELECT " + sel + " FROM (" + base + ")");
  return Object.fromEntries(
    [...NAMES, "qa", "qb", "dc", "dd"].map((n) => [
      n,
      row?.[n] === null || row?.[n] === undefined ? null : Number(row[n]),
    ]),
  );
}
const find = <T>(d: DashboardData | undefined, id: string) =>
  d?.blocks.find((b) => b.id === id) as T | undefined;

async function check(
  label: string,
  data: DashboardData | undefined,
  where: string,
  custom = false,
  tables = ["t", "t2", "t3"],
) {
  const p: string[] = [];
  for (const n of NAMES) {
    const b = find<KpiData>(data, "k_" + n);
    if (b?.current === undefined) {
      p.push(label + " k_" + n + " missing");
      continue;
    }
    const w = (await want(b.current.start, b.current.end, where, b.current.endAt))[n] ?? null;
    if (b.value !== w) p.push(label + " k_" + n + " " + b.value + " want " + w);
    if (b.previous) {
      const pw = (await want(b.previous.start, b.previous.end, where, b.previous.endAt))[n] ?? null;
      if (b.previousValue !== pw)
        p.push(label + " k_" + n + " prev " + b.previousValue + " want " + pw);
    }
  }
  for (const id of tables) {
    const t = find<TableData>(data, id);
    if (t?.window === undefined) {
      if (!custom || id === "t") p.push(label + " " + id + " missing");
      continue;
    }
    const cols = t.by.map((x) => x.column);
    const leaf = t.rows.filter((x) => x.kind === undefined);
    for (const row of t.rows) {
      let match: string;
      if (row.kind === "other") {
        const parent = row.keys
          .slice(0, row.keys.length - 1)
          .filter((k) => k !== undefined && k !== null);
        const sib = leaf.filter((x) => parent.every((k, i) => x.keys[i] === k));
        match = [
          ...parent.map((k, i) => cols[i] + " = " + lit(k)),
          "NOT (" +
            (sib
              .map(
                (x) =>
                  "(" +
                  cols.map((c, i) => c + " IS NOT DISTINCT FROM " + lit(x.keys[i])).join(" AND ") +
                  ")",
              )
              .join(" OR ") || "FALSE") +
            ")",
        ].join(" AND ");
      } else {
        match =
          row.keys
            .slice(0, row.level ?? row.keys.length)
            .map((k, i) => cols[i] + " IS NOT DISTINCT FROM " + lit(k))
            .join(" AND ") || "TRUE";
      }
      const w = await want(t.window.start, t.window.end, where + " AND " + match, t.window.endAt);
      for (const m of t.metrics) {
        const wm = m === "xsrc" && row.keys[0] === "North" && row.kind !== "other" ? w[m] : w[m];
        if (row.values[m] !== wm)
          p.push(
            label +
              " " +
              id +
              " " +
              JSON.stringify(row.keys) +
              " " +
              (row.kind ?? "") +
              " " +
              m +
              " " +
              row.values[m] +
              " want " +
              wm,
          );
      }
    }
    if (t.total) {
      const w = await want(t.window.start, t.window.end, where, t.window.endAt);
      for (const m of t.metrics)
        if (t.total.values[m] !== w[m])
          p.push(label + " " + id + " total " + m + " " + t.total.values[m] + " want " + w[m]);
    }
  }
  const line = find<LineData>(data, "trend");
  if (line && !custom) {
    const { buckets, window } = line.axis;
    for (const sr of line.series)
      for (const [i, st] of buckets.entries()) {
        const next = buckets[i + 1] ?? window.end;
        const w =
          (
            await want(
              st > window.start ? st : window.start,
              next < window.end ? next : window.end,
              where,
            )
          )[sr.metric] ?? null;
        if (sr.values[i] !== w)
          p.push(label + " trend " + sr.metric + " " + st + " " + sr.values[i] + " want " + w);
      }
  }
  return p;
}
function embedded<T>(html: string, attr: string): T | undefined {
  const m = html.match(
    new RegExp('<script type="application/json" ' + attr + "[^>]*>(.*?)</script>", "s"),
  );
  return m ? (JSON.parse(m[1] ?? "null") as T) : undefined;
}

describe("exact formula arithmetic above 2^53 against SQL HUGEINT/DECIMAL", () => {
  it("static page", async () => {
    const res = await run(root, project, "main");
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(await check("static", res.data, "TRUE")).toEqual([]);
  });

  it("segment states, presets, browser custom ranges and picks", async () => {
    await buildProject(root, ["--no-cache"]);
    const html = await readFile(path.join(root, "dist", "main", "index.html"), "utf8");
    const seg = readSegments(embedded(html, "data-hm-segments")) as SegmentData;
    const p: string[] = [];
    for (const key of Object.keys(seg.states)) {
      const st = seg.states[key];
      const where = key === "gold" ? "seg = 'gold'" : "TRUE";
      p.push(...(await check("[" + key + "]", st?.data, where)));
      for (const [k, d] of Object.entries(st?.periods?.presets ?? {}))
        p.push(...(await check("[" + key + "] " + k, d, where)));
      const custom = st?.periods?.custom;
      if (!custom || !st?.periods) {
        p.push("no custom");
        continue;
      }
      for (const range of [
        { start: "2026-01-10", end: "2026-02-20" },
        { start: "2026-02-03", end: "2026-02-04" },
      ]) {
        p.push(
          ...(await check(
            "[" + key + "] custom " + range.start,
            customRangeDashboard(custom, st.periods.filter, range),
            where,
            true,
          )),
        );
      }
    }
    const base = seg.states[""]?.data as DashboardData;
    for (const v of ["West", "East", "North"]) {
      const pk = seg.picks?.[crossKey("", "region", v)];
      const blocks = pk?.blocks["last_complete_month"];
      if (!blocks) {
        p.push("no pick " + v);
        continue;
      }
      const data = {
        ...base,
        blocks: base.blocks.map((b) => blocks.find((x) => x.id === b.id) ?? b),
      } as DashboardData;
      p.push(...(await check("pick " + v, data, "region = '" + v + "'", false, [])));
    }
    expect(p).toEqual([]);
  });

  it("query_metric", async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), {
      transport: server,
    });
    const c = new Client(
      { name: "t", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await c.connect(client);
      const p: string[] = [];
      for (const part of [NAMES.slice(0, 5), NAMES.slice(5)]) {
        const ans = (await c.callTool({
          name: "query_metric",
          arguments: { metrics: part, dashboard: "main" },
        })) as {
          isError?: boolean;
          structuredContent?: {
            values?: {
              metric: string;
              value: Value;
              current: { start: string; end: string; endAt?: string };
            }[];
          };
        };
        expect(ans.isError, JSON.stringify(ans).slice(0, 300)).toBeFalsy();
        for (const v of ans.structuredContent?.values ?? []) {
          const w = (await want(v.current.start, v.current.end, "TRUE", v.current.endAt))[v.metric];
          if (v.value !== w) p.push("mcp " + v.metric + " " + v.value + " want " + w);
        }
      }
      const grouped = (await c.callTool({
        name: "query_metric",
        arguments: {
          metrics: ["qdiff", "ddiff", "dchain"],
          by: ["region"],
          range: { start: "2026-01-01", end: "2026-02-28" },
        },
      })) as { isError?: boolean; structuredContent?: unknown };
      expect(grouped.isError, JSON.stringify(grouped).slice(0, 300)).toBeFalsy();
      console.log("GROUPED", JSON.stringify(grouped.structuredContent).slice(0, 1500));
      expect(p).toEqual([]);
    } finally {
      await c.close();
      await handle.close();
    }
  });
});
