import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { matchRegion } from "../../src/geo/aliases.js";
import { focusPresets } from "../../src/geo/focus-presets.js";
import { WORLD_COUNTRY_ENTRIES } from "../../src/geo/world-codes.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

const SWEEP = process.env.HM_SWEEP === "full";
let OUT = "";
const AS_OF = "2026-11-27";

type Truth = [raw: string | null, id: string | null, weight: number];
const T = (id: string | null, w: number, ...raws: (string | null)[]): Truth[] =>
  raws.map((r) => [r, id, w]);
const TRUTH: Truth[] = [
  ...T("FRA", 3, "France", "FR", "FRA", "250", "france"),
  ...T("DEU", 3, "Germany", "DE", "DEU", "276"),
  ...T("GBR", 3, "United Kingdom", "UK", "GB", "GBR", "826"),
  ...T("TUR", 2, "Türkiye", "Turkey", "TR"),
  ...T("RUS", 2, "Russia", "RU"),
  ...T("CYP", 1, "Cyprus", "CY"),
  ...T("MLT", 1, "Malta", "MT"),
  ...T("LUX", 1, "Luxembourg", "LU"),
  ...T("NOR", 1, "Norway", "NO"),
  ...T("SGP", 1, "Singapore", "SG"),
  ...T("KOS", 1, "Kosovo", "XK"),
  ...T("SOM", 1, "Somalia", "SO"),
  ...T("EGY", 2, "Egypt", "EG", "818"),
  ...T("SAU", 2, "Saudi Arabia", "SA"),
  ...T("MAR", 1, "Morocco", "MA"),
  ...T("ESH", 1, "Western Sahara", "EH"),
  ...T("PSE", 1, "Palestine", "PS"),
  ...T("ISR", 1, "Israel", "IL"),
  ...T("IRN", 1, "Iran", "IR"),
  ...T("USA", 4, "US", "USA", "United States"),
  ...T("BRA", 2, "Brazil", "BR"),
  ...T("CHN", 2, "China", "CN"),
  ...T("TWN", 1, "Taiwan", "158"),
  ...T("SOL", 1, "Somaliland"),
  ...T("CYN", 1, "Northern Cyprus"),
  ...T("HKG", 1, "Hong Kong", "HK"),
  ...T("JPN", 2, "Japan", "JP"),
  ...T("IDN", 1, "Indonesia", "ID"),
  ...T("VNM", 1, "Vietnam", "VN"),
  ...T(null, 1, "Atlantis", null, "Congo", "Korea"),
];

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
const rand = seeded(312);
const weighted = () => {
  const total = TRUTH.reduce((n, e) => n + e[2], 0);
  let x = rand() * total;
  for (const e of TRUTH) {
    x -= e[2];
    if (x < 0) return e[0];
  }
  return null;
};
const cell = (v: string | number | null) => {
  if (v === null) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
const day = (n: number) =>
  new Date(Date.parse("2025-12-01T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const LAST = Math.round(
  (Date.parse(`${AS_OF}T00:00:00Z`) - Date.parse("2025-12-01T00:00:00Z")) / 86400000,
);

function generate(n: number) {
  const orders = ["order_id,ordered_on,country,customer_id,amount,status,channel"];
  for (let i = 0; i < n; i++)
    orders.push(
      [
        i + 1,
        day(Math.floor(rand() * (LAST + 1))),
        weighted(),
        `C${Math.floor(rand() * 250)}`,
        rand() < 0.03 ? null : ((rand() < 0.05 ? -1 : 1) * (1 + rand() * 400)).toFixed(2),
        rand() < 0.2 ? "refunded" : "paid",
        ["web", "store", "partner"][Math.floor(rand() * 3)] ?? "web",
      ]
        .map(cell)
        .join(","),
    );
  orders.push([n + 1, AS_OF, "France", "C1", "10.00", "paid", "web"].join(","));
  const sessions = ["session_id,started_on,country,channel"];
  for (let i = 0; i < n * 3; i++)
    sessions.push(
      [
        i + 1,
        day(Math.floor(rand() * (LAST + 1))),
        weighted(),
        ["web", "store", "partner"][Math.floor(rand() * 3)] ?? "web",
      ]
        .map(cell)
        .join(","),
    );
  sessions.push([n * 3 + 1, AS_OF, "UK", "web"].join(","));
  return { orders: `${orders.join("\n")}\n`, sessions: `${sessions.join("\n")}\n` };
}

const paid = [{ column: "status", op: "eq", value: "paid" }];
const m = (spec: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...spec,
});
const ORD = { type: "aggregate", table: "orders", time: "ordered_on" };
const METRICS: Record<string, Record<string, unknown>> = {
  revenue: m({ ...ORD, aggregate: "sum", column: "amount", filters: paid }),
  orders: m({ ...ORD, aggregate: "count", filters: paid }),
  customers: m({ ...ORD, aggregate: "count_distinct", column: "customer_id" }),
  median_amount: m({ ...ORD, aggregate: "median", column: "amount" }),
  sessions: m({ type: "aggregate", table: "sessions", time: "started_on", aggregate: "count" }),
  aov: m({ type: "ratio", numerator: "revenue", denominator: "orders" }),
  conv: m({ type: "ratio", numerator: "orders", denominator: "sessions" }),
};

interface MapSpec {
  id: string;
  focus?: string | string[];
  value?: string;
  values?: string[];
  shape?: "symbols";
}
const MAPS: MapSpec[] = [
  { id: "plain", values: ["revenue", "customers", "aov", "conv"] },
  { id: "europe", focus: "europe", values: ["revenue", "customers", "aov", "conv"] },
  { id: "europe_med", focus: "Europe", value: "median_amount" },
  { id: "europe_sym", focus: "europe", value: "revenue", shape: "symbols" },
  { id: "eu27", focus: "eu27", values: ["revenue", "customers", "aov", "conv"] },
  { id: "mena", focus: "mena", values: ["revenue", "customers", "aov", "median_amount"] },
  { id: "easia", focus: "eastern-asia", values: ["revenue", "customers", "conv"] },
  { id: "nafrica", focus: "northern-africa", values: ["revenue", "customers"] },
  { id: "wasia", focus: "western asia", values: ["revenue", "aov"] },
  {
    id: "list_mixed",
    focus: ["france", "DE", "826", "TUR", "Singapore", "Kosovo", "MT", "Egypt"],
    values: ["revenue", "customers", "aov", "conv"],
  },
  { id: "list_undrawn", focus: ["Singapore", "Hong Kong"], values: ["revenue", "customers"] },
  { id: "list_numeric", focus: ["818", "682", "504"], value: "orders" },
  { id: "list_split", focus: ["Somalia", "Cyprus", "Egypt"], values: ["revenue", "customers"] },
  { id: "eafrica", focus: "eastern-africa", value: "revenue" },
];
const block = (s: MapSpec) => ({
  type: "map",
  id: s.id,
  geo: "world-countries",
  region: "country",
  ...(s.value ? { value: s.value } : {}),
  ...(s.values ? { values: s.values } : {}),
  ...(s.shape ? { shape: s.shape } : {}),
  ...(s.focus ? { focus: s.focus } : {}),
});
const PRESETS = [
  "last_7_days",
  "last_30_days",
  "last_90_days",
  "last_12_months",
  { to_date: "month" },
  { to_date: "quarter" },
  { to_date: "year" },
  { last_complete: "month" },
  { last_complete: "quarter" },
  { last_complete: "year" },
  "all_time",
];

const DRAWN = new Set(WORLD_COUNTRY_ENTRIES.filter((c) => c.drawn).map((c) => c.id));
const exec = async (root: string, args: string[]) => {
  let out = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, json: JSON.parse(out.trim().split("\n").pop() ?? "null") };
};
async function writeTree(root: string, files: Record<string, unknown>) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, typeof content === "string" ? content : toYaml(content));
  }
}

const EU =
  "AUT BEL BGR CYP CZE DEU DNK ESP EST FIN FRA GRC HRV HUN IRL ITA LTU LUX LVA MLT NLD POL PRT ROU SVK SVN SWE".split(
    " ",
  );
const MENA =
  "DZA BHR DJI EGY IRN IRQ JOR KWT LBN LBY MRT MAR OMN QAT SAU SOM SDN SYR TUN ARE PSE YEM".split(
    " ",
  );
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const SPLIT: [part: string, whole: string][] = [
  ["CYN", "CYP"],
  ["SOL", "SOM"],
];
const PLACED: [extra: string, like: string][] = [["KOS", "SRB"], ["TWN", "CHN"], ...SPLIT];
const withSplit = (ids: string[]) => [
  ...ids,
  ...SPLIT.filter(([part, whole]) => ids.includes(whole) && !ids.includes(part)).map(([p]) => p),
];
const withPlaced = (ids: string[]) => [
  ...ids,
  ...PLACED.filter(([_extra, like]) => ids.includes(like)).map(([e]) => e),
];
const M49 = new Map<string, Set<string>>(
  Object.entries({
    europe:
      "ALA ALB AND AUT BEL BGR BIH BLR CHE CZE DEU DNK ESP EST FIN FRA FRO GBR GGY GIB GRC HRV HUN IMN IRL ISL ITA JEY LIE LTU LUX LVA MCO MDA MKD MLT MNE NLD NOR POL PRT ROU RUS SJM SMR SRB SVK SVN SWE UKR VAT",
    "eastern-africa":
      "ATF BDI COM DJI ERI ETH IOT KEN MDG MOZ MUS MWI MYT REU RWA SOM SSD SYC TZA UGA ZMB ZWE",
    "western-asia": "ARE ARM AZE BHR CYP GEO IRQ ISR JOR KWT LBN OMN PSE QAT SAU SYR TUR YEM",
    "eastern-asia": "CHN HKG JPN KOR MAC MNG PRK",
    "northern-africa": "DZA EGY ESH LBY MAR SDN TUN",
  }).map(([k, v]) => [k, new Set(withPlaced(v.split(" ")))]),
);
const LISTS: Record<string, string[]> = {
  list_mixed: ["FRA", "DEU", "GBR", "TUR", "SGP", "KOS", "MLT", "EGY"],
  list_undrawn: ["SGP", "HKG"],
  list_numeric: ["EGY", "SAU", "MAR"],
  list_split: ["SOM", "CYP", "EGY"],
};
function members(s: MapSpec): string[] | undefined {
  if (s.focus === undefined) return undefined;
  if (Array.isArray(s.focus)) return withSplit(LISTS[s.id] ?? []);
  const k = slug(s.focus);
  if (k === "eu27") return withSplit(EU);
  if (k === "mena") return withSplit(MENA);
  return [...(M49.get(k) ?? [])];
}

let db: Awaited<ReturnType<Awaited<ReturnType<typeof DuckDBInstance.create>>["connect"]>>;
const q = async (sql: string) =>
  (await db.runAndReadAll(sql))
    .getRowObjects()
    .map((r) =>
      Object.fromEntries(
        Object.entries(r).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]),
      ),
    );
const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;

interface Ctx {
  start: string;
  end: string;
  orders?: string;
  sessions?: string;
}
const SRC: Record<string, ("orders" | "sessions")[]> = {
  revenue: ["orders"],
  orders: ["orders"],
  customers: ["orders"],
  median_amount: ["orders"],
  sessions: ["sessions"],
  aov: ["orders"],
  conv: ["orders", "sessions"],
};
const AGG: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  orders: "count(*) FILTER (WHERE status = 'paid')",
  customers: "count(DISTINCT customer_id)",
  median_amount: "median(amount)",
  aov: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0) / nullif(count(*) FILTER (WHERE status = 'paid'), 0)",
};
async function oracle(s: MapSpec, metric: string, c: Ctx) {
  const mem = members(s);
  const inFocus =
    (mem === undefined ? "" : ` AND t.id IN (${mem.map(lit).join(",")})`) +
    " AND t.id IN (" +
    [...DRAWN].map(lit).join(",") +
    ")";
  const base = (table: "orders" | "sessions", timeCol: string) =>
    "FROM " +
    table +
    " x JOIN truth t ON t.raw IS NOT DISTINCT FROM x.country WHERE t.id IS NOT NULL" +
    inFocus +
    " AND x." +
    timeCol +
    " >= DATE '" +
    c.start +
    "' AND x." +
    timeCol +
    " < DATE '" +
    c.end +
    "'" +
    (c[table] ? ` AND ${c[table]}` : "");
  const out = new Map<string | null, number | null>();
  if (metric === "conv") {
    const rows = await q(
      "WITH o AS (SELECT t.id, count(*) FILTER (WHERE status='paid') AS n " +
        base("orders", "ordered_on") +
        " GROUP BY ROLLUP (t.id))," +
        " s AS (SELECT t.id, count(*) AS n " +
        base("sessions", "started_on") +
        " GROUP BY ROLLUP (t.id))," +
        " k AS (SELECT DISTINCT t.id " +
        base("orders", "ordered_on") +
        " UNION SELECT DISTINCT t.id " +
        base("sessions", "started_on") +
        ")" +
        " SELECT k.id, coalesce(o.n,0)::DOUBLE / nullif(coalesce(s.n,0),0) AS v FROM k LEFT JOIN o ON o.id = k.id LEFT JOIN s ON s.id = k.id" +
        " UNION ALL SELECT NULL, (SELECT n FROM o WHERE id IS NULL)::DOUBLE / nullif((SELECT n FROM s WHERE id IS NULL),0)",
    );
    for (const r of rows)
      out.set((r.id as string | null) ?? null, r.v === null ? null : Number(r.v));
    if (!out.has(null) || [...out.keys()].length === 1) out.set(null, out.get(null) ?? null);
    return out;
  }
  const src =
    SRC[metric]?.[0] === "sessions"
      ? (["sessions", "started_on"] as const)
      : (["orders", "ordered_on"] as const);
  const agg = metric === "sessions" ? "count(*)" : (AGG[metric] as string);
  const rows = await q(`SELECT t.id, ${agg} AS v ${base(src[0], src[1])} GROUP BY ROLLUP (t.id)`);
  for (const r of rows) out.set((r.id as string | null) ?? null, r.v === null ? null : Number(r.v));
  return out;
}
async function oracleMatch(s: MapSpec, metric: string, c: Ctx) {
  const mem = members(s);
  const parts = (SRC[metric] ?? []).map((t) => {
    const tc = t === "orders" ? "ordered_on" : "started_on";
    const paidOnly =
      t === "orders" && ["revenue", "orders", "aov", "conv"].includes(metric)
        ? " AND x.status = 'paid'"
        : "";
    return (
      "SELECT x.country AS k FROM " +
      t +
      " x WHERE x." +
      tc +
      " >= DATE '" +
      c.start +
      "' AND x." +
      tc +
      " < DATE '" +
      c.end +
      "'" +
      paidOnly +
      (c[t] ? ` AND ${c[t]}` : "")
    );
  });
  const rows = await q(
    "SELECT u.k, count(*) AS n, any_value(t.id) AS id FROM (" +
      parts.join(" UNION ALL ") +
      ") u LEFT JOIN truth t ON t.raw IS NOT DISTINCT FROM u.k GROUP BY u.k",
  );
  const out = new Map<string | null, { rows: number; region: string | null }>();
  for (const r of rows) {
    const id = (r.id as string | null) ?? null;
    const shown = id !== null && DRAWN.has(id) && (mem === undefined || mem.includes(id));
    out.set((r.k as string | null) ?? null, { rows: Number(r.n), region: shown ? id : null });
  }
  return out;
}
const close = (a: number | null | undefined, b: number | null | undefined) =>
  (a ?? null) === null || (b ?? null) === null
    ? (a ?? null) === (b ?? null)
    : Math.abs((a as number) - (b as number)) <= 1e-9 * Math.max(1, Math.abs(b as number));

function readings(map: MapData) {
  return (
    map.values ?? [
      {
        metric: map.metric,
        regions: map.regions,
        total: map.total,
        additive: map.additive,
        window: map.window,
        empty: map.empty,
        match: map.match,
        scale: map.scale,
      },
    ]
  );
}
async function compare(
  tag: string,
  s: MapSpec,
  map: MapData | undefined,
  extra: Omit<Ctx, "start" | "end">,
  problems: string[],
  opts: { custom?: boolean; window?: { start: string; end: string } } = {},
) {
  if (map === undefined) {
    problems.push(`${tag}: map missing`);
    return;
  }
  for (const v of readings(map)) {
    const w =
      opts.window ??
      v.window ??
      (tag.includes("/all_time/") ? { start: "1900-01-01", end: "2100-01-01" } : undefined);
    if (w === undefined) {
      if (!v.empty) problems.push(`${tag}/${v.metric}: no window`);
      continue;
    }
    const c = { start: w.start, end: w.end, ...extra };
    const t = `${tag}/${v.metric}`;
    if (opts.custom && (v.metric === "customers" || v.metric === "median_amount")) {
      if (v.regions.some((r) => r.value !== null) || v.total !== null)
        problems.push(`${t}: non-additive metric shows numbers on a custom range`);
      continue;
    }
    const e = await oracle(s, v.metric, c);
    const got = new Map(v.regions.map((r) => [r.id, r.value] as const));
    const want = new Map([...e].filter(([k]) => k !== null));
    for (const [id, x] of want)
      if (!got.has(id as string)) problems.push(`${t}: oracle region ${id} missing (${x})`);
    for (const [id, x] of got) {
      if (!want.has(id)) problems.push(`${t}: extra region ${id} = ${x}`);
      else if (!close(x, want.get(id))) problems.push(`${t}: ${id} ${x} oracle ${want.get(id)}`);
    }
    const total = e.get(null) ?? (want.size === 0 ? null : null);
    if (!(want.size === 0 && (v.total === null || v.total === 0)) && !close(v.total, total))
      problems.push(`${t}: total ${v.total} oracle ${total}`);
    if (v.additive)
      for (const r of v.regions)
        if (r.value !== null && v.total) {
          if (!close(r.share ?? null, r.value / v.total))
            problems.push(`${t}: share ${r.id} ${r.share} vs ${r.value / v.total}`);
        }
    if (!opts.custom) {
      const om = await oracleMatch(s, v.metric, c);
      const gm = new Map(v.match.map((x) => [x.key === null ? null : String(x.key), x] as const));
      for (const [k, x] of om) {
        const g = gm.get(k);
        if (!g) {
          problems.push(`${t}: match key ${JSON.stringify(k)} missing`);
          continue;
        }
        if (g.rows !== x.rows)
          problems.push(`${t}: match ${JSON.stringify(k)} rows ${g.rows} oracle ${x.rows}`);
        if ((g.region ?? null) !== x.region && !(x.region !== null && !got.has(x.region)))
          problems.push(`${t}: match ${JSON.stringify(k)} region ${g.region} oracle ${x.region}`);
      }
      for (const k of gm.keys())
        if (!om.has(k)) problems.push(`${t}: extra match key ${JSON.stringify(k)}`);
    }
  }
}

let ROOT = "";
const pages: Record<string, string> = {};
let buildReport: {
  maps?: {
    dashboard: string;
    block: string;
    rows: Record<string, number>;
    entries: { key: unknown; rows: number; status: string; region?: string }[];
  }[];
};
const payload = (name: string, attr: string) => {
  const m = new RegExp(`<script type="application/json" ${attr}[^>]*>(.*?)</script>`, "s").exec(
    pages[name] ?? "",
  );
  if (!m) return undefined;
  const parsed = JSON.parse(m[1] as string);
  return attr === "data-hm-segments" ? readSegments(parsed) : parsed;
};
const maps = (d: DashboardData) =>
  new Map(d.blocks.filter((b) => b.type === "map").map((b) => [b.id, b as MapData]));
const PERIOD = { type: "period", id: "period", options: PRESETS, default: "last_90_days" };
const SEL_MAPS = MAPS.filter((s) =>
  ["plain", "europe", "eu27", "mena", "list_mixed"].includes(s.id),
);

beforeAll(async () => {
  OUT = await mkdtemp(path.join(tmpdir(), "hm-focus-"));
  ROOT = path.join(OUT, "main");
  const data = generate(SWEEP ? 4000 : 1200);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Focus attack",
      timezone: "America/New_York",
      sources: {
        orders: { type: "csv", path: "orders.csv" },
        sessions: { type: "csv", path: "sessions.csv" },
      },
    },
    "orders.csv": data.orders,
    "sessions.csv": data.sessions,
    "segments/emea_raw.yaml": {
      label: "EMEA raw",
      filters: [
        {
          column: "country",
          op: "in",
          values: ["France", "UK", "Egypt", "Brazil", "SG", "Atlantis", "Kosovo"],
        },
      ],
    },
    "dashboards/presets.yaml": {
      title: "Presets",
      period: { asOf: "latest_data", range: "last_90_days", compare: "none" },
      filters: [PERIOD],
      blocks: MAPS.map(block),
    },
    "dashboards/sel.yaml": {
      title: "Sel",
      period: { asOf: "latest_data", range: "last_90_days", compare: "none" },
      filters: [{ type: "select", id: "country", column: "country", default: "UK" }],
      blocks: SEL_MAPS.map(block),
    },
    "dashboards/chan.yaml": {
      title: "Chan",
      period: { asOf: "latest_data", range: "last_30_days", compare: "none" },
      filters: [
        { ...PERIOD, default: "last_30_days" },
        {
          type: "select",
          id: "channel",
          column: "channel",
          multiple: true,
          default: ["web", "store"],
        },
      ],
      blocks: SEL_MAPS.map(block),
    },
    "dashboards/seg.yaml": {
      title: "Seg",
      period: { asOf: "latest_data", range: "last_90_days", compare: "none" },
      filters: [{ type: "segment", id: "segments", segments: ["emea_raw"], default: ["emea_raw"] }],
      blocks: SEL_MAPS.map(block),
    },
  };
  for (const [n, s] of Object.entries(METRICS)) files[`metrics/${n}.yaml`] = s;
  if (!SWEEP) delete files["dashboards/chan.yaml"];
  await writeTree(ROOT, files);
  const b = await exec(ROOT, ["build", "--json"]);
  if (b.code !== 0)
    throw new Error(
      JSON.stringify(
        b.json.diagnostics.filter((d: { severity: string }) => d.severity === "error"),
      ).slice(0, 3000),
    );
  buildReport = b.json;
  for (const n of ["presets", "sel", ...(SWEEP ? ["chan"] : []), "seg"])
    pages[n] = await readFile(path.join(ROOT, "dist", n, "index.html"), "utf8");
  db = await (await DuckDBInstance.create(":memory:")).connect();
  for (const t of ["orders", "sessions"])
    await db.run(
      "CREATE TABLE " +
        t +
        "_raw AS SELECT * FROM read_csv(" +
        lit(path.join(ROOT, `${t}.csv`)) +
        ", all_varchar = true)",
    );
  await db.run(
    "CREATE TABLE orders AS SELECT order_id, CAST(ordered_on AS DATE) AS ordered_on, country, customer_id, CAST(amount AS DOUBLE) AS amount, status, channel FROM orders_raw",
  );
  await db.run(
    "CREATE TABLE sessions AS SELECT session_id, CAST(started_on AS DATE) AS started_on, country, channel FROM sessions_raw",
  );
  await db.run("CREATE TABLE truth (raw VARCHAR, id VARCHAR)");
  await db.run(
    "INSERT INTO truth VALUES " +
      TRUTH.map(
        ([r, id]) => `(${r === null ? "NULL" : lit(r)},${id === null ? "NULL" : lit(id)})`,
      ).join(","),
  );
}, 900_000);
afterAll(async () => {
  db?.closeSync();
  await rm(OUT, { recursive: true, force: true });
});

describe("focus against an independent DuckDB oracle", () => {
  it("the truth table agrees with the alias matcher", () => {
    const bad = TRUTH.filter(([r, id]) => {
      const m = matchRegion("world-countries", r);
      return (m.kind === "matched" || m.kind === "not_drawn" ? m.id : null) !== id;
    });
    expect(bad).toEqual([]);
  });

  it("presets have their sources' membership (KOS with SRB, TWN with CHN, CYN with CYP, SOL with SOM)", () => {
    const problems: string[] = [];
    for (const [k, p] of focusPresets()) {
      if (k === "eu27" || k === "mena") {
        const want = withSplit(k === "eu27" ? EU : MENA);
        const a = [...p.ids].sort().join(","),
          b = [...want].sort().join(",");
        if (a !== b) problems.push(`${k}: ${a} vs ${b}`);
        continue;
      }
      const want = M49.get(k);
      if (!want) continue;
      const got = new Set(p.ids);
      const missing = [...want].filter((x) => !got.has(x));
      const extra = [...got].filter((x) => !want.has(x));
      if (missing.length || extra.length)
        problems.push(`${k}: missing ${missing.join(" ")} extra ${extra.join(" ")}`);
    }
    for (const k of M49.keys())
      if (!focusPresets().has(k) && [...(M49.get(k) ?? [])].some((x) => DRAWN.has(x)))
        problems.push(
          "oracle area without preset: " +
            k +
            " (" +
            [...(M49.get(k) ?? [])].filter((x) => DRAWN.has(x)).length +
            " drawn)",
        );
    expect(problems).toEqual([]);
  });

  it("every period preset: every focused map against the oracle", async () => {
    const p = payload("presets", "data-hm-periods") as PeriodData;
    const problems: string[] = [];
    for (const [key, data] of Object.entries(p.presets)) {
      const ms = maps(data);
      for (const s of MAPS) await compare(`presets/${key}/${s.id}`, s, ms.get(s.id), {}, problems);
    }
    expect(problems).toEqual([]);
  }, 600_000);

  it("custom ranges from day cubes against the oracle", async () => {
    const p = payload("presets", "data-hm-periods") as PeriodData;
    const problems: string[] = [];
    const span = p.custom?.span;
    if (!span) {
      problems.push("no custom span");
    }
    const wins = [
      ["2026-11-01", "2026-11-28"],
      ["2026-03-10", "2026-03-11"],
      ["2025-12-01", "2026-11-28"],
      ["2026-06-15", "2026-08-02"],
    ];
    for (const [a, b] of wins) {
      const data = customRangeDashboard(p.custom as NonNullable<PeriodData["custom"]>, p.filter, {
        start: a as string,
        end: b as string,
      });
      const ms = maps(data);
      for (const s of MAPS)
        await compare(`custom ${a}..${b}/${s.id}`, s, ms.get(s.id), {}, problems, {
          custom: true,
          window: { start: a as string, end: b as string },
        });
    }
    expect(problems).toEqual([]);
  }, 600_000);

  it("every choice of a select filter on the country column, against the oracle", async () => {
    const sp = payload("sel", "data-hm-segments") as {
      states: Record<string, { select: Record<string, unknown>; data: DashboardData }>;
    };
    const problems: string[] = [];
    const choices = Object.keys(sp.states);
    if (choices.length < 25) problems.push(`only ${choices.length} choices`);
    for (const [k, st] of Object.entries(sp.states).filter((_, i) => SWEEP || i % 5 === 0)) {
      const chosen = (JSON.parse(k) as [string[], string])[0];
      let where = "TRUE";
      if (chosen.length > 0) {
        const ids = new Set<string>();
        const raws: string[] = [];
        for (const c of chosen) {
          const hit = TRUTH.find(([r]) => r === c);
          if (hit?.[1]) ids.add(hit[1]);
          else raws.push(c);
        }
        const idRaws = TRUTH.filter(([r, id]) => r !== null && id !== null && ids.has(id)).map(
          ([r]) => r as string,
        );
        const all = [...idRaws, ...raws];
        where = `x.country IN (${all.map(lit).join(",")})`;
      }
      const ms = maps(st.data);
      for (const s of SEL_MAPS)
        await compare(
          `sel ${k}/${s.id}`,
          s,
          ms.get(s.id),
          { orders: where, sessions: where },
          problems,
        );
    }
    expect(problems).toEqual([]);
  }, 900_000);

  it.runIf(SWEEP)(
    "multiple select on channel × every period preset, against the oracle",
    async () => {
      const sp = payload("chan", "data-hm-segments") as {
        states: Record<string, { data: DashboardData | PeriodData }>;
      };
      const problems: string[] = [];
      for (const [k, st] of Object.entries(sp.states)) {
        const chosen = (JSON.parse(k) as [string[], string])[0];
        const where = chosen.length === 0 ? "" : `x.channel IN (${chosen.map(lit).join(",")})`;
        const presets =
          "presets" in st.data
            ? (st.data as PeriodData).presets
            : { only: st.data as DashboardData };
        for (const [pk, d] of Object.entries(presets)) {
          const ms = maps(d);
          for (const s of SEL_MAPS)
            await compare(
              `chan ${k}/${pk}/${s.id}`,
              s,
              ms.get(s.id),
              where ? { orders: where, sessions: where } : {},
              problems,
            );
        }
      }
      expect(problems).toEqual([]);
    },
    900_000,
  );

  it("a segment on raw country spellings, on and off, against the oracle", async () => {
    const sp = payload("seg", "data-hm-segments") as {
      states: Record<string, { data: DashboardData }>;
    };
    const problems: string[] = [];
    for (const [k, st] of Object.entries(sp.states)) {
      const on = k.includes("emea_raw");
      if (Object.keys(sp.states).length !== 2)
        problems.push(`states ${Object.keys(sp.states).join("|")}`);
      const where = on
        ? "x.country IN ('France','UK','Egypt','Brazil','SG','Atlantis','Kosovo')"
        : "";
      const ms = maps(st.data);
      for (const s of SEL_MAPS)
        await compare(
          `seg ${k}/${s.id}`,
          s,
          ms.get(s.id),
          where ? { orders: where, sessions: where } : {},
          problems,
        );
    }
    expect(problems).toEqual([]);
  }, 600_000);

  it("the build match report marks outside, not_drawn and matched like the oracle", async () => {
    const problems: string[] = [];
    for (const s of MAPS.filter((x) => x.focus !== undefined)) {
      const reps = (buildReport.maps ?? []).filter(
        (r) => r.dashboard === "presets" && r.block === s.id,
      );
      if (reps.length === 0) {
        problems.push(`${s.id}: no report`);
        continue;
      }
      const mem = members(s) ?? [];
      for (const rep of reps) {
        let outside = 0;
        for (const e of rep.entries) {
          const hit = TRUTH.find(([r]) => r === (e.key === null ? null : String(e.key)));
          const id = hit?.[1] ?? null;
          const want =
            id === null
              ? e.key === "Congo" || e.key === "Korea"
                ? "ambiguous"
                : "unmatched"
              : !mem.includes(id)
                ? "outside"
                : DRAWN.has(id)
                  ? "matched"
                  : "not_drawn";
          if (e.status !== want)
            problems.push(`${s.id}/${JSON.stringify(e.key)}: ${e.status} want ${want}`);
          if (want === "outside") outside += e.rows;
        }
        if (rep.rows.outside !== outside)
          problems.push(`${s.id}: rows.outside ${rep.rows.outside} want ${outside}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("split territories", () => {
  it.each([
    ["mena", "Somaliland", "matched"],
    ["eastern-africa", "Somaliland", "matched"],
    ["eu27", "Northern Cyprus", "matched"],
    ["western-asia", "Northern Cyprus", "matched"],
    [["Somalia", "Cyprus"], "Somaliland", "matched"],
    [["Somalia", "Cyprus"], "Northern Cyprus", "matched"],
    [["Egypt"], "Somaliland", "outside"],
  ] as const)(
    "focus %j counts %s rows as %s",
    async (focus, key, status) => {
      const root = path.join(OUT, "split", slug(JSON.stringify(focus)));
      await writeTree(root, {
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Split",
          timezone: "America/New_York",
          sources: { orders: { type: "csv", path: "orders.csv" } },
        },
        "orders.csv":
          "order_id,ordered_on,country,customer_id,amount,status,channel\n1,2026-11-27,Somalia,C1,10,paid,web\n2,2026-11-27,Somaliland,C2,5,paid,web\n3,2026-11-27,Cyprus,C3,7,paid,web\n4,2026-11-27,Northern Cyprus,C4,3,paid,web\n5,2026-11-27,Egypt,C5,1,paid,web\n",
        "metrics/revenue.yaml": METRICS.revenue,
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: "latest_data", range: "last_30_days", compare: "none" },
          blocks: [
            {
              type: "map",
              id: "m",
              geo: "world-countries",
              region: "country",
              value: "revenue",
              shape: "symbols",
              focus,
            },
          ],
        },
      });
      const b = await exec(root, ["build", "--json"]);
      const rep = (b.json.maps ?? [])[0] as { entries: { key: string; status: string }[] };
      expect(rep.entries.find((e) => e.key === key)?.status).toBe(status);
    },
    120_000,
  );
});
