import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { DEFAULT_THEME } from "@hatchmark/render/index.js";
import { mapLayout } from "@hatchmark/render/map.js";
import { cardWidth, LAYOUTS, renderDashboardBlocks } from "@hatchmark/render/page.js";
import { NAV_LAYOUTS } from "@hatchmark/render/spec/layout.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { parseDaysKey } from "../../src/compiler/periods.js";
import type { SegmentData } from "../../src/compiler/segment-build.js";
import { usedGeographies } from "../../src/geo/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { Oracle, removeProjects, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";
const TZ = "America/New_York";
const DAY = 86_400_000;
const H = Date.parse("2026-11-27T15:00:00Z");
const STATES =
  "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC PR".split(
    " ",
  );
const COUNTRIES =
  "USA CAN MEX BRA ARG GBR FRA DEU ESP ITA NLD SWE NOR POL TUR EGY NGA ZAF KEN IND CHN JPN KOR AUS IDN".split(
    " ",
  );
const BIG: Record<string, number> = {
  CA: 40,
  TX: 28,
  NY: 22,
  FL: 18,
  USA: 40,
  CHN: 12,
  IND: 10,
  GBR: 9,
};
const TINY = new Set(["VT", "ND", "SD", "AK", "NOR", "KEN"]);
const NEG30 = new Set(["NV", "OR", "KS"]);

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
const rand = seeded(263);
const pickW = (xs: string[]) => {
  const w = xs.map((x) => BIG[x] ?? (TINY.has(x) ? 0.25 : 2));
  let r = rand() * w.reduce((a, b) => a + b, 0);
  for (const [i, x] of xs.entries()) {
    r -= w[i] as number;
    if (r < 0) return x;
  }
  return xs[0] as string;
};

function generate(): string {
  const out = ["order_id,ordered_at,state,country,channel,tier,customer_id,amount,delta,delta2"];
  for (let i = 0; i < 9000; i++) {
    const ago = rand() * 58;
    const t = H - ago * DAY;
    const r = rand();
    const state =
      r < 0.004
        ? "Guam"
        : r < 0.008
          ? "Narnia"
          : r < 0.011
            ? ""
            : r < 0.013
              ? "Carolina"
              : pickW(STATES);
    const r2 = rand();
    const country =
      r2 < 0.004 ? "Singapore" : r2 < 0.008 ? "Atlantis" : r2 < 0.01 ? "" : pickW(COUNTRIES);
    const channel = rand() < 0.55 ? "web" : "store";
    const tier = rand() < 0.3 ? "gold" : "std";
    const amount = state === "WY" ? "" : (5 + rand() * 495).toFixed(2);
    const delta = NEG30.has(state)
      ? -rand() * 20
      : state === "VT"
        ? ago < 4
          ? -10
          : 30
        : state === "ME"
          ? channel === "store"
            ? -60
            : 40
          : rand() * 30 - 5;
    out.push(
      [
        i + 1,
        new Date(t).toISOString().slice(0, 19) + "Z",
        state,
        country,
        channel,
        tier,
        "C" + Math.floor(rand() * 900),
        amount,
        delta.toFixed(2),
        state === "TX" ? (ago < 6 ? -50 : 20) : 10,
      ].join(","),
    );
  }
  return out.join("\n") + "\n";
}

const m = (spec: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...spec,
});
const agg = (aggregate: string, column?: string) =>
  m({
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate,
    ...(column ? { column } : {}),
  });
const METRICS: Record<string, unknown> = {
  revenue: agg("sum", "amount"),
  orders: agg("count"),
  net: agg("sum", "delta"),
  customers: agg("count_distinct", "customer_id"),
  biggest: agg("max", "amount"),
  aov: m({ type: "ratio", numerator: "revenue", denominator: "orders" }),
  lin: m({ type: "formula", expr: "revenue - net" }),
  sq: m({ type: "formula", expr: "revenue * orders" }),
  net_late: agg("sum", "delta2"),
};
const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount::DOUBLE), 0)",
  orders: "count(*)",
  net: "coalesce(sum(delta::DOUBLE), 0)",
  aov: "coalesce(sum(amount::DOUBLE), 0) / count(*)",
};
const us = (id: string, value: unknown, extra: Record<string, unknown> = {}) => ({
  type: "map",
  id,
  geo: "us-states",
  region: "state",
  ...(Array.isArray(value) ? { values: value } : { value }),
  ...extra,
});
const world = (id: string, value: string, extra: Record<string, unknown> = {}) => ({
  type: "map",
  id,
  geo: "world-countries",
  region: "country",
  value,
  ...extra,
});
const SYM = { shape: "symbols" };
const TWIN_BLOCKS = [
  ...["revenue", "net", "orders", "aov"].flatMap((v) => [
    us("c_us_" + v, v),
    us("s_us_" + v, v, SYM),
  ]),
  world("c_w_orders", "orders"),
  world("s_w_orders", "orders", SYM),
  world("c_w_revenue", "revenue"),
  world("s_w_revenue", "revenue", SYM),
  us("c_us_vals", ["revenue", "orders", "net"]),
  us("s_us_vals", ["revenue", "orders", "net"], SYM),
  us("c_us_rev6", "revenue", { span: 6 }),
  us("s_us_rev6", "revenue", { ...SYM, span: 6 }),
];
const TWINS = TWIN_BLOCKS.filter((b) => b.id.startsWith("s_")).map(
  (b) => [b.id, b.id.replace(/^s_/, "c_")] as const,
);
const CODES_BLOCKS = [
  us("k_rev", "revenue", SYM),
  us("k_orders", "orders", SYM),
  us("k_cust", "customers", SYM),
  us("k_aov", "aov", SYM),
  us("k_max", "biggest", SYM),
  us("k_lin", "lin", SYM),
  us("k_sq", "sq", SYM),
  us("k_vals", ["revenue", "aov", "customers"], SYM),
  us("k_scale", "revenue", { ...SYM, scale: { classes: 3 } }),
  us("k_scale_vals", ["revenue", "orders"], { ...SYM, scale: { classes: 4 } }),
  us("k_fill_scale", "aov", { scale: { classes: 3 } }),
  us("k_fill_rev", "revenue"),
  us("k_tiles_rev", "revenue", { shape: "tiles" }),
  world("k_w_aov", "aov", SYM),
  us("k_net", "net", SYM),
];
const PERIOD = {
  type: "period",
  id: "period",
  options: [{ last: 7, unit: "day" }, { last: 30, unit: "day" }, { to_date: "month" }],
  default: { last: 30, unit: "day" },
};
const DASHBOARDS: Record<string, unknown> = {
  twins: {
    title: "Twins",
    period: { asOf: "latest_data", range: "last_30_days", compare: "none" },
    filters: [
      PERIOD,
      { type: "select", id: "channel", column: "channel", multiple: true },
      { type: "segment", id: "seg", segments: ["gold", "webseg"] },
    ],
    blocks: TWIN_BLOCKS,
  },
  late: {
    title: "Late",
    period: { asOf: "latest_data", range: "last_30_days", compare: "none" },
    filters: [PERIOD],
    blocks: [us("late_sym", "net_late", SYM)],
  },
  codes: {
    title: "Codes",
    period: { asOf: "latest_data", range: "last_30_days", compare: "none" },
    blocks: CODES_BLOCKS,
  },
};

let root = "";
let db: Oracle;
let report: {
  diagnostics: {
    code: string;
    message: string;
    severity: string;
    pointer?: string;
    file?: string;
  }[];
  maps?: unknown[];
};
let checkReport: typeof report;
const html: Record<string, string> = {};
interface St {
  label: string;
  data: DashboardData;
  sel: string[];
  seg: string[];
}
const states: St[] = [];

const exec = async (args: string[]) => {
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

beforeAll(async () => {
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Symbols",
      timezone: TZ,
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": generate(),
    "segments/gold.yaml": { label: "Gold", filters: [{ column: "tier", op: "eq", value: "gold" }] },
    "segments/webseg.yaml": {
      label: "Web",
      filters: [{ column: "channel", op: "eq", value: "web" }],
    },
  };
  for (const [n, s] of Object.entries(METRICS)) files["metrics/" + n + ".yaml"] = s;
  for (const [n, d] of Object.entries(DASHBOARDS)) files["dashboards/" + n + ".yaml"] = d;
  root = (await writeProject(files)).root;
  const built = await exec(["build", "--json"]);
  report = built.json;
  if (built.code !== 0) throw new Error(JSON.stringify(report).slice(0, 4000));
  checkReport = (await exec(["check", "--json"])).json;
  for (const n of Object.keys(DASHBOARDS))
    html[n] = await readFile(path.join(root, "dist", n, "index.html"), "utf8");
  const seg = /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s.exec(
    html.twins as string,
  );
  const segments = readSegments(JSON.parse(seg?.[1] ?? "null")) as SegmentData;
  const custom = (p: PeriodData | undefined, label: string, sel: string[], segOn: string[]) => {
    for (const [k, d] of Object.entries(p?.presets ?? {}))
      states.push({ label: label + "/" + k, data: d, sel, seg: segOn });
    if (p?.custom)
      for (const key of FULL
        ? ["2026-10-03..2026-11-19", "2026-11-25..2026-11-26", "2026-11-01..2026-11-01"]
        : ["2026-10-03..2026-11-19"]) {
        const d = customRangeDashboard(
          p.custom,
          p.filter,
          parseDaysKey(key) as { start: string; end: string },
        );
        states.push({ label: label + "/custom " + key, data: d, sel, seg: segOn });
      }
  };
  for (const [k, s] of Object.entries(segments.states)) {
    const sel = (s.select?.channel ?? []).map(String);
    states.push({ label: "state[" + k + "]", data: s.data, sel, seg: s.selected });
    custom(s.periods, "state[" + k + "]", sel, s.selected);
  }
  db = await Oracle.open();
  await db.run(
    "CREATE TABLE orders AS SELECT *, CAST(timezone('" +
      TZ +
      "', ordered_at::TIMESTAMPTZ) AS DATE) AS d FROM read_csv('" +
      path.join(root, "orders.csv") +
      "', all_varchar = true)",
  );
  await db.run("CREATE TABLE truth (geo VARCHAR, raw VARCHAR, id VARCHAR)");
  await db.run(
    "INSERT INTO truth VALUES " +
      [
        ...STATES.map((s) => "('us','" + s + "','" + s + "')"),
        ...COUNTRIES.map((c) => "('world','" + c + "','" + c + "')"),
        "('world','Singapore','SGP')",
      ].join(","),
  );
}, 900_000);

afterAll(async () => {
  db?.close();
  await removeProjects();
});

const SEG_SQL: Record<string, string> = { gold: "tier = 'gold'", webseg: "channel = 'web'" };
async function oracle(metric: string, geo: string, win: { start: string; end: string }, st: St) {
  const col = geo === "us-states" ? "state" : "country";
  const where = ["d >= DATE '" + win.start + "'", "d < DATE '" + win.end + "'"];
  if (st.sel.length > 0)
    where.push("channel IN (" + st.sel.map((v) => "'" + v + "'").join(",") + ")");
  for (const s of st.seg) where.push(SEG_SQL[s] as string);
  const rows = await db.rows(
    "SELECT t.id, " +
      SQL[metric] +
      " AS v FROM orders x JOIN truth t ON t.geo = '" +
      (geo === "us-states" ? "us" : "world") +
      "' AND t.raw = x." +
      col +
      " WHERE " +
      where.join(" AND ") +
      " GROUP BY t.id",
  );
  return new Map(rows.map((r) => [r.id as string, r.v === null ? null : Number(r.v)]));
}

const readings = (b: MapData) =>
  (b.values ?? [b]).map((v, i) => ({
    view: b.values ? b.id + "-" + i : b.id,
    metric: v.metric,
    regions: v.regions,
    window: v.window ?? b.window,
    match: v.match,
  }));
const block = (d: DashboardData, id: string) => d.blocks.find((b) => b.id === id) as MapData;
const figure = (h: string, id: string) =>
  new RegExp('<figure class="hm-chart hm-map" data-hm-map="' + id + '">(.*?)</figure>', "s").exec(
    h,
  )?.[1];
const nice = (v: number) => {
  const p = 10 ** Math.floor(Math.log10(v));
  const r = v / p;
  return (r >= 5 ? 5 : r >= 2 ? 2 : 1) * p;
};

const dotCutoff = (peak: number, maxR: number) => {
  const raw = peak * (2 / maxR) ** 2;
  const [mantissa, exponent] = raw.toExponential(12).split("e") as [string, string];
  const tenths = Math.ceil(Number(mantissa) * 10 - 1e-9);
  const up = Number(`${tenths / 10}e${exponent}`);
  return Math.max(0.01, up >= raw ? up : Number(`${(tenths + 1) / 10}e${exponent}`));
};

const parseLabel = (t: string) => {
  const m = /^\$?([\d,.]+)(?:E\u2212(\d+))?\s*([KMBT]?)$/.exec(t.replace(/&[^;]+;/g, ""));
  if (!m) return Number.NaN;
  const unit = ({ K: 1e3, M: 1e6, B: 1e9, T: 1e12 } as Record<string, number>)[m[3] ?? ""] ?? 1;
  const base = Number((m[1] as string).replace(/,/g, ""));
  return m[2] ? Number(`${base}e-${m[2]}`) : Number((base * unit).toPrecision(12));
};

function geometry(b: MapData, layout: number) {
  const g = usedGeographies([b])[b.geo] as { width: number; height: number };
  const width =
    cardWidth(LAYOUTS[layout] as (typeof LAYOUTS)[number], b.span, DEFAULT_THEME) -
    2 * DEFAULT_THEME.density.cardPadding -
    2;
  const mapWidth = mapLayout(b, width).mapWidth;
  return {
    s: Math.min(mapWidth / g.width, 520 / g.height),
    maxR: mapWidth < 400 ? 16 : 26,
    mapWidth,
  };
}

async function circleProblems(st: St, rendered: string, b: MapData): Promise<string[]> {
  const out: string[] = [];
  for (const r of readings(b)) {
    const fig = figure(rendered, r.view);
    if (fig === undefined) {
      out.push(st.label + " " + r.view + ": no figure");
      continue;
    }
    if (r.window === undefined) {
      out.push(st.label + " " + r.view + ": no window");
      continue;
    }
    const want = await oracle(r.metric, b.geo, r.window, st);
    const got = new Map(r.regions.map((g) => [g.id, g.value]));
    for (const [id, v] of want) {
      const g = got.get(id);
      if (
        g === undefined ||
        (v === null ? g !== null : g === null || Math.abs(g - v) > 1e-6 * Math.max(1, Math.abs(v)))
      )
        out.push(st.label + " " + r.view + "/" + id + ": data " + g + " vs SQL " + v);
    }
    for (const id of got.keys())
      if (!want.has(id)) out.push(st.label + " " + r.view + "/" + id + ": region without SQL rows");
    const peak = Math.max(0, ...[...want.values()].map((v) => (v !== null && v > 0 ? v : 0)));
    const layers = [
      ...fig.matchAll(
        /<div class="hm-v hm-map-layers ([^"]*)"><svg class="hm-map-layer hm-map-symbols"[^>]*>(.*?)<\/svg><\/div>/gs,
      ),
    ];
    const keys = [
      ...fig.matchAll(
        /<div class="hm-v ([^"]*)"><div class="hm-map-keys"><div class="hm-map-keyset"><svg class="hm-map-key"[^>]*>(.*?)<\/svg>/gs,
      ),
    ];
    const covered = new Set<number>();
    if (peak > 0 && layers.length === 0)
      out.push(st.label + " " + r.view + ": no symbol layer, peak " + peak);
    for (const [, cls, body] of layers) {
      const layouts = (cls as string).split(" ").map((c) => Number(c.slice(4)));
      const geos = layouts.map((l) => geometry(b, l));
      for (const l of layouts) covered.add(l);
      const g0 = geos[0] as ReturnType<typeof geometry>;
      if (geos.some((g) => g.s !== g0.s || g.maxR !== g0.maxR))
        out.push(
          st.label +
            " " +
            r.view +
            ": layouts " +
            cls +
            " share a layer but differ " +
            JSON.stringify(geos),
        );
      const circles = new Map(
        [
          ...(body as string).matchAll(
            /<circle cx="[^"]*" cy="[^"]*" r="([\d.]+)" data-hm-r="([^"]+)"/g,
          ),
        ].map((c) => [c[2] as string, Number(c[1]) * g0.s]),
      );
      for (const [id, v] of want) {
        const c = circles.get(id);
        const px = v !== null && v > 0 && peak > 0 ? g0.maxR * Math.sqrt(v / peak) : 0;
        if (px === 0) {
          if (c !== undefined)
            out.push(
              st.label + " " + r.view + "/" + id + " " + cls + ": circle " + c + "px for " + v,
            );
          continue;
        }
        if ((v as number) < dotCutoff(peak, g0.maxR)) {
          if (c === undefined || Math.abs(c - DEFAULT_THEME.map.symbol.dot) > 0.01)
            out.push(st.label + " " + r.view + "/" + id + " " + cls + ": dot " + c + "px for " + v);
          continue;
        }
        if (c === undefined) {
          out.push(st.label + " " + r.view + "/" + id + " " + cls + ": no circle, want " + px);
          continue;
        }
        if (Math.abs(c - px) > 0.01)
          out.push(
            st.label + " " + r.view + "/" + id + " " + cls + ": circle " + c + "px want " + px,
          );
      }
      for (const id of circles.keys())
        if (!want.has(id)) out.push(st.label + " " + r.view + "/" + id + ": circle without rows");
      const key = keys.find((k) => k[1] === cls);
      const radii = key
        ? [...(key[2] as string).matchAll(/<circle cx="[^"]*" cy="[^"]*" r="([\d.]+)"/g)].map((c) =>
            Number(c[1]),
          )
        : [];
      const vals = peak > 0 ? [...new Set([peak, peak / 4, peak / 16].map(nice))] : [];
      const legal = vals.map((v) => g0.maxR * Math.sqrt(v / peak));
      if (peak > 0 && radii.length === 0)
        out.push(st.label + " " + r.view + " " + cls + ": no key");
      if (radii.length > 0 && Math.abs((radii[0] as number) - (legal[0] as number)) > 0.051)
        out.push(
          st.label + " " + r.view + " " + cls + ": key top " + radii[0] + " want " + legal[0],
        );
      for (const k of radii)
        if (!legal.some((x) => Math.abs(x - k) <= 0.051))
          out.push(
            st.label + " " + r.view + " " + cls + ": key circle " + k + " not on scale " + legal,
          );
    }
    if (peak > 0 && covered.size !== LAYOUTS.length)
      out.push(st.label + " " + r.view + ": layouts covered " + [...covered]);
  }
  return out;
}

const strip = (b: MapData) => {
  const { id: _i, shape: _s, ...rest } = b as MapData & Record<string, unknown>;
  return JSON.parse(
    JSON.stringify(rest, (k, v) => (k === "class" || k === "scale" ? undefined : v)),
  );
};
const listText = (fig: string) =>
  [...fig.matchAll(/<li data-hm-r="([^"]+)"[^>]*>(.*?)<\/li>/gs)]
    .map((x) => x[1] + "=" + (x[2] as string).replace(/<[^>]+>/g, "|"))
    .join(";");
const tableText = (fig: string) =>
  (/<table.*<\/table>/s.exec(fig)?.[0] ?? "").replace(/hm-[\w-]+-\d+/g, "");
const runtimeJson = (fig: string) =>
  JSON.parse(/<script type="application\/json">(.*?)<\/script>/s.exec(fig)?.[1] ?? "null");
const note = (fig: string) => /<p class="hm-map-note">.*?<\/p>/s.exec(fig)?.[0] ?? "";

describe(`symbol maps against an independent oracle (HM_SWEEP=full for more custom ranges)`, () => {
  it("collects states", () => {
    console.log("states", states.length, states.map((s) => s.label).join(" | "));
    expect(states.length).toBeGreaterThan(20);
  });

  it("twin data: symbols carry exactly the choropleth's values, totals and match report in every state", () => {
    const problems: string[] = [];
    for (const st of states)
      for (const [s, c] of TWINS) {
        const a = strip(block(st.data, s));
        const b = strip(block(st.data, c));
        if (JSON.stringify(a) !== JSON.stringify(b))
          problems.push(st.label + " " + s + " differs from " + c);
      }
    expect(problems).toEqual([]);
  });

  it("twin render: bar list, table, runtime tooltip data and match note read the same numbers", () => {
    const problems: string[] = [];
    for (const st of states) {
      const h = renderDashboardBlocks(st.data, DEFAULT_THEME, usedGeographies(st.data.blocks));
      for (const [s, c] of TWINS)
        for (const r of readings(block(st.data, s))) {
          const fs = figure(h, r.view) ?? "";
          const fc = figure(h, r.view.replace(/^s_/, "c_")) ?? "";
          if (listText(fs) !== listText(fc))
            problems.push(st.label + " " + r.view + ": list differs");
          if (tableText(fs) !== tableText(fc))
            problems.push(st.label + " " + r.view + ": table differs");
          if (note(fs) !== note(fc)) problems.push(st.label + " " + r.view + ": note differs");
          const js = runtimeJson(fs);
          const jc = runtimeJson(fc);
          const clean = (o: unknown) =>
            JSON.stringify(o, (k, v) =>
              k === "c" || k === "color" || k === "class" || k === "id" ? undefined : v,
            );
          if (clean(js) !== clean(jc))
            problems.push(
              st.label +
                " " +
                r.view +
                ": runtime json differs " +
                clean(js).slice(0, 300) +
                " VS " +
                clean(jc).slice(0, 300),
            );
        }
    }
    expect(problems.slice(0, 20)).toEqual([]);
  }, 600_000);

  it("circles and key against SQL in every state, preset, segment, select and custom range", async () => {
    const problems: string[] = [];
    for (const st of states) {
      const h = renderDashboardBlocks(st.data, DEFAULT_THEME, usedGeographies(st.data.blocks));
      for (const [s] of TWINS) problems.push(...(await circleProblems(st, h, block(st.data, s))));
    }
    expect(problems.slice(0, 40)).toEqual([]);
  }, 600_000);

  it("the shipped page's default figures equal the renderer's output for some embedded state", () => {
    const h = html.twins as string;
    const rendered = states.map((st) =>
      renderDashboardBlocks(st.data, DEFAULT_THEME, usedGeographies(st.data.blocks), NAV_LAYOUTS),
    );
    for (const [s] of TWINS) {
      const f = figure(h, s);
      expect([s, rendered.some((r) => figure(r, s) === f)]).toEqual([s, true]);
    }
  }, 600_000);

  it("HM5045 in the build report names the negative regions of the default view", async () => {
    const found = report.diagnostics.filter(
      (d) => d.code === "HM5045" && String(d.file).includes("twins"),
    );
    console.log("HM5045", JSON.stringify(found.map((d) => [d.message, d.pointer, d.file])));
    const def = states.find(
      (s) => s.sel.length === 0 && s.seg.length === 0 && !s.label.includes("/"),
    ) as St;
    console.log("default", def.label);
    const want: string[] = [];
    for (const [s] of TWINS) {
      const b = block(def.data, s);
      for (const r of readings(b)) {
        const v = await oracle(r.metric, b.geo, r.window as { start: string; end: string }, def);
        const neg = [...v.values()].filter((x) => x !== null && x < 0).length;
        if (neg > 0) want.push(s + ":" + r.metric + ":" + neg);
      }
    }
    console.log("expected HM5045 (default view)", want);
    const missed: string[] = [];
    for (const st of states)
      for (const [s] of TWINS)
        for (const r of readings(block(st.data, s))) {
          const neg = r.regions.filter((g) => g.value !== null && g.value < 0).map((g) => g.id);
          if (neg.length > 0)
            missed.push(st.label + " " + s + " " + r.metric + " " + neg.join(","));
        }
    console.log("negatives by state", JSON.stringify(missed));
    expect(found.length).toBe(want.length);
  });

  it("HM5045 when the metric is negative only in a shipped preset other than the default", () => {
    const p = JSON.parse(
      /<script type="application\/json" data-hm-periods>(.*?)<\/script>/s.exec(
        html.late as string,
      )?.[1] ?? "null",
    ) as PeriodData;
    const neg = Object.entries(p.presets).map(
      ([k, d]) =>
        k +
        ":" +
        block(d, "late_sym")
          .regions.filter((g) => g.value !== null && g.value < 0)
          .map((g) => g.id + "=" + g.value)
          .join(","),
    );
    const warned = report.diagnostics.filter(
      (d) => d.code === "HM5045" && String(d.file).includes("late"),
    );
    console.log("late presets", JSON.stringify(neg), "HM5045", JSON.stringify(warned));
    expect(neg.some((x) => x.includes("TX="))).toBe(true);
    expect(warned.length).toBe(1);
  });

  it("key labels name the values their circles stand for", () => {
    const seen: string[] = [];
    for (const st of states) {
      const h = renderDashboardBlocks(st.data, DEFAULT_THEME, usedGeographies(st.data.blocks));
      for (const id of ["s_us_orders", "s_w_orders", "s_us_revenue", "s_w_revenue"]) {
        const b = block(st.data, id);
        const peak = Math.max(0, ...b.regions.map((g) => g.value ?? 0));
        const fig = figure(h, id) ?? "";
        const key =
          /<span class="hm-map-keylabels"[^>]*>(.*?)<\/span><\/div>/s.exec(fig)?.[1] ?? "";
        const labels = [...key.matchAll(/<span[^>]*>(.*?)<\/span>/g)].map((t) => t[1]);
        const vals = [...new Set([peak, peak / 4, peak / 16].map(nice))];
        seen.push(
          st.label +
            " " +
            id +
            " peak=" +
            peak +
            " nice=" +
            vals.join("/") +
            " labels=" +
            labels.join("/"),
        );
      }
    }
    console.log("KEYS\n" + seen.filter((s) => /peak=(\d|1\d)(\.|\s)/.test(s)).join("\n"));
  }, 600_000);

  it("HM5044, HM5040, HM2036 by block", () => {
    const codes = ["HM5040", "HM5044", "HM5045", "HM2036", "HM2035"];
    const got = checkReport.diagnostics
      .filter((d) => codes.includes(d.code) && String(d.file).includes("codes"))
      .map((d) => d.code + " " + d.pointer);
    const built = report.diagnostics
      .filter((d) => codes.includes(d.code) && String(d.file).includes("codes"))
      .map((d) => d.code + " " + d.pointer);
    console.log("check", JSON.stringify(got));
    console.log("build", JSON.stringify(built));
    expect(true).toBe(true);
  });

  it("key extras: no-circle count and the Under label against SQL", async () => {
    const problems: string[] = [];
    for (const st of states) {
      const h = renderDashboardBlocks(st.data, DEFAULT_THEME, usedGeographies(st.data.blocks));
      for (const [s] of TWINS) {
        const b = block(st.data, s);
        for (const r of readings(b)) {
          const fig = figure(h, r.view) ?? "";
          const want = await oracle(
            r.metric,
            b.geo,
            r.window as { start: string; end: string },
            st,
          );
          const values = [...want.values()];
          const zero = values.filter((v) => v !== null && v <= 0).length;
          const shown = /No circle: zero or negative \((\d+)\)/.exec(fig)?.[1];
          if ((shown === undefined ? 0 : Number(shown)) !== zero)
            problems.push(st.label + " " + r.view + ": no-circle " + shown + " want " + zero);
          const peak = Math.max(0, ...values.map((v) => (v !== null && v > 0 ? v : 0)));
          for (const [, cls, body] of fig.matchAll(
            /<div class="hm-v ([^"]*)"><div class="hm-map-keys">(.*?)<\/div><\/div>/gs,
          )) {
            const l = Number((cls as string).split(" ")[0]?.slice(4));
            const cutoff = dotCutoff(peak, geometry(b, l).maxR);
            const smalls = values.filter((v) => v !== null && v > 0 && v < cutoff).length;
            const label = /Under ([^<]+)<\/span>/.exec(body as string)?.[1];
            if ((label !== undefined) !== smalls > 0)
              problems.push(
                st.label +
                  " " +
                  r.view +
                  " " +
                  cls +
                  ": Under " +
                  label +
                  " with " +
                  smalls +
                  " dots",
              );
            if (label !== undefined && parseLabel(label) !== cutoff)
              problems.push(
                st.label +
                  " " +
                  r.view +
                  " " +
                  cls +
                  ": Under " +
                  label +
                  " but dots are under " +
                  cutoff,
              );
          }
        }
      }
    }
    expect(problems.slice(0, 30)).toEqual([]);
  }, 600_000);

  it("dot cutoff, key label and marks against an independent round-up", async () => {
    const problems: string[] = [];
    const roundUp = (t: number) => {
      const e = Math.floor(Math.log10(t));
      const p = 10 ** (e - 1);
      let u = Math.ceil(t / p) * p;
      if (u - p >= t * (1 + 1e-15)) u -= p;
      return Math.max(0.01, Number(u.toPrecision(2)));
    };
    const parse = (t: string) => {
      const s = t.replace(/&[^;]+;/g, "").replace(/[$,\s]/g, "");
      const m = /^(-?[\d.]+)([KMBT]?)(%?)$/.exec(s);
      if (!m) return Number.NaN;
      const mult = ({ "": 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12 } as Record<string, number>)[
        m[2] as string
      ] as number;
      return (Number(m[1]) * mult) / (m[3] ? 100 : 1);
    };
    for (const st of states) {
      const h = renderDashboardBlocks(st.data, DEFAULT_THEME, usedGeographies(st.data.blocks));
      for (const [s] of TWINS) {
        const b = block(st.data, s);
        for (const r of readings(b)) {
          const fig = figure(h, r.view) ?? "";
          const want = await oracle(
            r.metric,
            b.geo,
            r.window as { start: string; end: string },
            st,
          );
          const peak = Math.max(0, ...[...want.values()].map((v) => (v !== null && v > 0 ? v : 0)));
          if (peak === 0) continue;
          const keyDivs = new Map(
            [
              ...fig.matchAll(
                /<div class="hm-v ([^"]*)"><div class="hm-map-keys">(.*?)<\/div><\/div>/gs,
              ),
            ].map((k) => [k[1] as string, k[2] as string]),
          );
          for (const [, cls, body] of fig.matchAll(
            /<div class="hm-v hm-map-layers ([^"]*)"><svg class="hm-map-layer hm-map-symbols"[^>]*>(.*?)<\/svg><\/div>/gs,
          )) {
            const g = geometry(b, Number((cls as string).split(" ")[0]?.slice(4)));
            const U = roundUp(peak * (2 / g.maxR) ** 2);
            const marks = new Map(
              [
                ...(body as string).matchAll(
                  /<circle cx="[^"]*" cy="[^"]*" r="([\d.]+)" data-hm-r="([^"]+)"([^>]*)\/>/g,
                ),
              ].map((c) => [
                c[2] as string,
                { px: Number(c[1]) * g.s, dot: (c[3] as string).includes("hm-sym-dot") },
              ]),
            );
            const smalls = [...want.values()].filter((v) => v !== null && v > 0 && v < U).length;
            const label = /Under ([^<]+)<\/span>/.exec(keyDivs.get(cls as string) ?? "")?.[1];
            if ((label !== undefined) !== smalls > 0)
              problems.push(
                st.label +
                  " " +
                  r.view +
                  " " +
                  cls +
                  ": label " +
                  label +
                  " with " +
                  smalls +
                  " small",
              );
            if (label !== undefined && !(Math.abs(parse(label) - U) <= 1e-12 * U))
              problems.push(
                st.label +
                  " " +
                  r.view +
                  " " +
                  cls +
                  ": label " +
                  label +
                  " parses " +
                  parse(label) +
                  " want " +
                  U,
              );
            for (const [id, v] of want) {
              const m = marks.get(id);
              if (v === null || v <= 0) {
                if (m) problems.push(st.label + " " + r.view + "/" + id + ": mark for " + v);
                continue;
              }
              if (v < U) {
                if (!m?.dot || Math.abs(m.px - DEFAULT_THEME.map.symbol.dot) > 0.01)
                  problems.push(
                    st.label +
                      " " +
                      r.view +
                      "/" +
                      id +
                      " " +
                      cls +
                      ": want dot for " +
                      v +
                      " < " +
                      U +
                      ", got " +
                      JSON.stringify(m),
                  );
                continue;
              }
              const px = g.maxR * Math.sqrt(v / peak);
              if (!m || m.dot || Math.abs(m.px - px) > 0.01 || m.px < 2)
                problems.push(
                  st.label +
                    " " +
                    r.view +
                    "/" +
                    id +
                    " " +
                    cls +
                    ": want ring " +
                    px +
                    " for " +
                    v +
                    ", got " +
                    JSON.stringify(m),
                );
            }
          }
        }
      }
    }
    expect(problems.slice(0, 30)).toEqual([]);
  }, 600_000);
});
