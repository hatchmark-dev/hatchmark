import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import type { MapData, MapValue } from "../../src/compiler/dashboard-data.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, run, writeProject } from "./fixture.js";

type Truth = [
  raw: string | null,
  id: string | null,
  status: "matched" | "not_drawn" | "unmatched" | "ambiguous",
];
const TRUTH: Truth[] = [
  ["Norway", "NOR", "matched"],
  ["NO", "NOR", "matched"],
  ["Svalbard and Jan Mayen", "SJM", "matched"],
  ["SJ", "SJM", "matched"],
  ["744", "SJM", "matched"],
  ["Svalbard", "SJM", "matched"],
  ["China", "CHN", "matched"],
  ["Hong Kong", "HKG", "matched"],
  ["HK", "HKG", "matched"],
  ["Hong Kong SAR, China", "HKG", "matched"],
  ["China, Hong Kong SAR", "HKG", "matched"],
  ["Netherlands", "NLD", "matched"],
  ["BQ", "BES", "matched"],
  ["Caribbean Netherlands", "BES", "matched"],
  ["Bonaire", "BES", "matched"],
  ["Curaçao", "CUW", "matched"],
  ["Aruba", "ABW", "matched"],
  ["France", "FRA", "matched"],
  ["FR", "FRA", "matched"],
  ["French Guiana", "GUF", "matched"],
  ["GF", "GUF", "matched"],
  ["Réunion", "REU", "matched"],
  ["Singapore", "SGP", "matched"],
  ["SG", "SGP", "matched"],
  ["702", "SGP", "matched"],
  ["Malta", "MLT", "matched"],
  ["Bahrain", "BHR", "matched"],
  ["Monaco", "MCO", "matched"],
  ["Vatican", "VAT", "matched"],
  ["Tuvalu", "TUV", "matched"],
  ["Fiji", "FJI", "matched"],
  ["Australia", "AUS", "matched"],
  ["Cocos (Keeling) Islands", "CCK", "matched"],
  ["HMD", "HMD", "matched"],
  ["Saint Helena", "SHN", "matched"],
  ["Nigeria", "NGA", "matched"],
  ["Brazil", "BRA", "matched"],
  ["Bouvet Island", "BVT", "matched"],
  ["Antarctica", "ATA", "not_drawn"],
  ["United States", "USA", "matched"],
  ["Guam", "GUM", "matched"],
  ["American Samoa", "ASM", "matched"],
  ["Samoa", "WSM", "matched"],
  ["New Zealand", "NZL", "matched"],
  ["Tokelau", "TKL", "matched"],
  ["Comoros", "COM", "matched"],
  ["Atlantis", null, "unmatched"],
  ["Virgin Islands", null, "ambiguous"],
  [null, null, "unmatched"],
];
const MEMBERS: Record<string, string[]> = {
  europe: ["NOR", "SJM", "NLD", "FRA", "MLT", "MCO", "VAT"],
  "latin-america-and-the-caribbean": ["BES", "CUW", "ABW", "GUF", "BRA", "BVT"],
  oceania: ["TUV", "FJI", "AUS", "CCK", "HMD", "NZL", "TKL", "WSM", "GUM", "ASM"],
  "western-africa": ["NGA", "SHN"],
  "australia-and-new-zealand": ["AUS", "CCK", "HMD", "NZL"],
  "south-eastern-asia": ["SGP"],
  "eastern-asia": ["CHN", "HKG"],
  "eastern-africa": ["COM", "REU"],
  "south-america": ["BRA", "GUF", "BVT"],
};
interface M {
  id: string;
  value?: string;
  values?: string[];
  focus?: string | string[];
  members?: string[] | undefined;
  shape?: "symbols";
}
const LISTS: [string, string[], string[]][] = [
  ["l_nor_sjm", ["Norway", "Svalbard and Jan Mayen"], ["NOR", "SJM"]],
  ["l_nld", ["Netherlands", "BES", "Aruba", "Curaçao"], ["NLD", "BES", "ABW", "CUW"]],
  ["l_chn_hkg", ["China", "Hong Kong"], ["CHN", "HKG"]],
  ["l_chn", ["China"], ["CHN"]],
  ["l_sgp_hkg", ["Singapore", "Hong Kong"], ["SGP", "HKG"]],
  ["l_sgp", ["Singapore"], ["SGP"]],
  ["l_fra", ["France", "French Guiana", "Réunion"], ["FRA", "GUF", "REU"]],
  ["l_tuv_fji", ["Tuvalu", "Fiji"], ["TUV", "FJI"]],
  ["l_usa", ["United States", "Guam", "American Samoa"], ["USA", "GUM", "ASM"]],
];
const PRESET_MAPS: M[] = Object.keys(MEMBERS).map((k) => ({
  id: `p_${k.replace(/-/g, "_")}`,
  value: "revenue",
  focus: k,
  members: MEMBERS[k],
}));
const MAPS: M[] = [
  { id: "w_rev", value: "revenue" },
  { id: "w_aov", value: "aov" },
  { id: "w_cust", value: "customers" },
  { id: "w_switch", values: ["revenue", "aov"] },
  { id: "w_sym", value: "revenue", shape: "symbols" },
  ...PRESET_MAPS,
  { id: "p_europe_aov", value: "aov", focus: "europe", members: MEMBERS.europe },
  {
    id: "p_oceania_switch",
    values: ["revenue", "customers"],
    focus: "oceania",
    members: MEMBERS.oceania,
  },
  ...LISTS.map(([id, focus, members]): M => ({ id, value: "revenue", focus, members })),
];
const block = (s: M) => ({
  type: "map",
  id: s.id,
  geo: "world-countries",
  region: "country",
  ...(s.value ? { value: s.value } : {}),
  ...(s.values ? { values: s.values } : {}),
  ...(s.shape ? { shape: s.shape } : {}),
  ...(s.focus ? { focus: s.focus } : {}),
});
const paid = [{ column: "status", op: "eq", value: "paid" }];
const m = (spec: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...spec,
});
const METRICS = {
  revenue: m({
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "sum",
    column: "amount",
    filters: paid,
  }),
  orders: m({
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count",
    filters: paid,
  }),
  customers: m({
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count_distinct",
    column: "customer_id",
    filters: paid,
  }),
  aov: m({ type: "ratio", numerator: "revenue", denominator: "orders" }),
};
const SQLV: Record<string, string> = {
  revenue: "sum(amount::DOUBLE) FILTER (WHERE status = 'paid')",
  orders: "count(*) FILTER (WHERE status = 'paid')",
  customers: "count(DISTINCT customer_id) FILTER (WHERE status = 'paid')",
  aov: "coalesce(sum(amount::DOUBLE) FILTER (WHERE status = 'paid'), 0) / nullif(count(*) FILTER (WHERE status = 'paid'), 0)",
};
const ADDITIVE: Record<string, boolean> = {
  revenue: true,
  orders: true,
  customers: false,
  aov: false,
};

function generate(): string {
  let seed = 357;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const lines = ["id,ordered_at,country,amount,status,customer_id"];
  let id = 1;
  const add = (
    country: string | null,
    amount: string,
    status: string,
    cust: string,
    day = 1 + Math.floor(rand() * 20),
  ) => {
    const c =
      country === null ? "" : /[",]/.test(country) ? `"${country.replaceAll('"', '""')}"` : country;
    lines.push(
      [id++, `2026-11-${String(day).padStart(2, "0")}T12:00:00Z`, c, amount, status, cust].join(
        ",",
      ),
    );
  };
  for (const [raw, idc] of TRUTH) {
    if (raw === "Monaco" || raw === "Vatican") continue;
    const n = 2 + Math.floor(rand() * 6);
    for (let i = 0; i < n; i++)
      add(
        raw,
        `${10 + Math.floor(rand() * 900)}.25`,
        rand() < 0.8 ? "paid" : "refunded",
        `c${Math.floor(rand() * 40)}`,
      );
    void idc;
  }
  add("Monaco", "500.00", "refunded", "c1");
  add("Monaco", "70.00", "refunded", "c2");
  add("Vatican", "", "paid", "c3");
  add("Vatican", "", "paid", "c4");
  add("Hong Kong", "1000.00", "paid", "hk-tie");
  add("Singapore", "1000.00", "paid", "sg-tie");
  return `${lines.join("\n")}\n`;
}

let root = "";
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
afterAll(async () => {
  await removeProjects();
});

it("joins region values to shapes, dots, focus members and notes as SQL over the same rows says", async () => {
  const csv = generate();
  const DASH: Record<string, { maps: M[]; filters?: unknown[] }> = {
    all: { maps: MAPS },
    sel: {
      maps: MAPS.filter((x) =>
        ["w_rev", "p_europe", "l_sgp_hkg", "p_south_eastern_asia"].includes(x.id),
      ),
      filters: [
        {
          type: "select",
          id: "country",
          column: "country",
          multiple: true,
          default: ["Singapore", "Hong Kong", "Monaco"],
        },
      ],
    },
    empty: {
      maps: MAPS.filter((x) => ["w_rev", "p_europe", "l_nor_sjm"].includes(x.id)),
      filters: [{ type: "select", id: "status", column: "status", default: "refunded" }],
    },
  };
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Region join",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": csv,
  };
  for (const [k, v] of Object.entries(METRICS)) files[`metrics/${k}.yaml`] = v;
  for (const [name, d] of Object.entries(DASH))
    files[`dashboards/${name}.yaml`] = {
      title: name,
      period: { asOf: "latest_data", range: "all_time", compare: "none" },
      ...(d.filters ? { filters: d.filters } : {}),
      blocks: d.maps.map(block),
    };
  root = (await writeProject(files)).root;
  const built = await exec(["build", "--json"]);
  const db = await Oracle.open();
  await db.run(
    "CREATE TABLE orders AS SELECT * FROM read_csv('" +
      path.join(root, "orders.csv") +
      "', all_varchar = true)",
  );
  await db.run("CREATE TABLE truth (raw VARCHAR, id VARCHAR, kind VARCHAR)");
  const lit = (v: unknown) => (v === null ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);
  await db.run(
    `INSERT INTO truth VALUES ${TRUTH.map((t) => `(${t.map(lit).join(",")})`).join(",")}`,
  );
  const problems: string[] = [];
  const info: Record<string, unknown> = {
    code: built.code,
    diags: [
      ...new Set(
        (built.json?.diagnostics ?? []).map(
          (d: { code: string; message: string }) =>
            `${d.code} ${d.message.replace(/map "[^"]+"( \([a-z]+\))?/, "map").slice(0, 200)}`,
        ),
      ),
    ],
  };
  const { project } = await loadAt(root);
  const REMOTE: Record<string, string[]> = {
    p_europe: ["SJM"],
    p_europe_aov: ["SJM"],
    p_latin_america_and_the_caribbean: ["BVT"],
    p_south_america: ["BVT"],
    p_western_africa: ["SHN"],
    p_australia_and_new_zealand: ["CCK", "HMD"],
    p_oceania: ["ASM", "GUM", "HMD", "TKL", "WSM"],
    p_oceania_switch: ["ASM", "GUM", "HMD", "TKL", "WSM"],
    l_tuv_fji: ["TUV"],
    l_nld: ["ABW", "BES", "CUW"],
    l_fra: ["REU"],
    l_usa: ["ASM", "GUM"],
  };
  const DOTS = new Set([
    "HKG",
    "BES",
    "CUW",
    "ABW",
    "REU",
    "SGP",
    "MLT",
    "BHR",
    "MCO",
    "VAT",
    "TUV",
    "CCK",
    "HMD",
    "SHN",
    "BVT",
    "GUM",
    "ASM",
    "WSM",
    "TKL",
    "COM",
  ]);
  const close = (a: unknown, b: unknown) =>
    a === null || a === undefined
      ? b === null || b === undefined
      : typeof a === "number" &&
        typeof b === "number" &&
        Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
  for (const [name, d] of Object.entries(DASH)) {
    const page = await readFile(path.join(root, "dist", name, "index.html"), "utf8").catch(
      () => "",
    );
    if (!page) {
      problems.push(`${name}: no page`);
      continue;
    }
    const ran = await run(root, project, name);
    const where =
      " AND substr(o.ordered_at, 1, 10) < (SELECT max(substr(ordered_at, 1, 10)) FROM orders)" +
      (name === "sel"
        ? " AND o.country IN (SELECT raw FROM truth WHERE kind = 'matched' AND id IN ('SGP','HKG','MCO'))"
        : name === "empty"
          ? " AND o.status = 'refunded'"
          : "");
    for (const s of d.maps) {
      const metrics = s.values ?? [s.value as string];
      const blk = ran.data?.blocks.find((b) => b.id === s.id) as MapData | undefined;
      if (!blk) {
        problems.push(`${name}/${s.id}: no data block`);
        continue;
      }
      for (let mi = 0; mi < metrics.length; mi++) {
        const metric = metrics[mi] as string;
        const fid = s.values ? `${s.id}-${mi}` : s.id;
        const tag = `${name}/${fid}(${metric})`;
        const bad = (msg: string) => problems.push(`${tag}: ${msg}`);
        const v = s.values ? (blk.values?.[mi] as MapValue) : blk;
        const fig = [
          ...page.matchAll(
            /<figure class="hm-chart hm-map" data-hm-map="([^"]+)">([\s\S]*?)<\/figure>/g,
          ),
        ].find((f) => f[1] === fid);
        if (!fig) {
          bad("no figure");
          continue;
        }
        const html = fig[2] as string;
        const mem = s.members ? ` AND t.id IN (${s.members.map(lit).join(",")})` : "";
        const sqlv = SQLV[metric] as string;
        const agg = metric === "revenue" ? `coalesce(${sqlv}, 0)` : sqlv;
        const per = await db.rows(
          "SELECT t.id, " +
            agg +
            " AS v FROM orders o JOIN truth t ON t.raw IS NOT DISTINCT FROM nullif(o.country, '') WHERE t.kind = 'matched'" +
            mem +
            where +
            " GROUP BY t.id",
        );
        const tot =
          (
            await db.rows(
              "SELECT " +
                agg +
                " AS v FROM orders o JOIN truth t ON t.raw IS NOT DISTINCT FROM nullif(o.country, '') WHERE t.kind = 'matched'" +
                mem +
                where,
            )
          )[0]?.v ?? null;
        const ranked = await db.rows(
          "SELECT id, rank() OVER (ORDER BY v DESC) AS r FROM (SELECT t.id, " +
            agg +
            " AS v FROM orders o JOIN truth t ON t.raw IS NOT DISTINCT FROM nullif(o.country, '') WHERE t.kind = 'matched'" +
            mem +
            where +
            " GROUP BY t.id) WHERE v IS NOT NULL",
        );
        const rank = new Map(ranked.map((r) => [r.id as string, r.r as number]));
        const quantiles = [0.2, 0.4, 0.6, 0.8];
        const cuts = (
          await db.rows(
            `SELECT unnest(quantile_cont(v, [${quantiles.join(",")}])) AS q FROM (SELECT t.id, ${agg} AS v FROM orders o JOIN truth t ON t.raw IS NOT DISTINCT FROM nullif(o.country, '') WHERE t.kind = 'matched'${mem}${where} GROUP BY t.id) WHERE v IS NOT NULL`,
          )
        ).flatMap((r) => (r.q === null ? [] : [Number(r.q)]));
        const sqlBreaks = cuts.filter((b, i) => i === 0 || b > (cuts[i - 1] as number));
        const sqlClass = (value: number) => sqlBreaks.filter((b) => value >= b).length;
        const colourOf = new Map<number, string | null>();
        const sqlIds = new Set(per.map((r) => r.id as string));
        const engIds = new Set(v.regions.map((g) => g.id));
        for (const id of sqlIds)
          if (!engIds.has(id)) bad(`SQL has ${id} but the map's regions do not`);
        for (const id of engIds) if (!sqlIds.has(id)) bad(`map has ${id} but SQL does not`);
        if (!close(v.total, tot)) bad(`total ${v.total} vs SQL ${tot}`);
        for (const r of per) {
          const g = v.regions.find((x) => x.id === r.id);
          if (!g) continue;
          if (!close(g.value, r.v)) bad(`${r.id} value ${g.value} vs SQL ${r.v}`);
          if (g.rank !== rank.get(r.id as string))
            bad(`${r.id} rank ${g.rank} vs SQL ${rank.get(r.id as string)}`);
          const share =
            ADDITIVE[metric] && typeof r.v === "number" && typeof tot === "number" && tot !== 0
              ? r.v / tot
              : undefined;
          if (!close(g.share, share)) bad(`${r.id} share ${g.share} vs SQL ${share}`);
        }
        const rawRows = await db.rows(
          "SELECT o.country AS raw, t.id, t.kind, count(*) AS n FROM orders o LEFT JOIN truth t ON t.raw IS NOT DISTINCT FROM nullif(o.country, '') WHERE o.status = 'paid'" +
            where +
            " GROUP BY ALL",
        );
        let outsideRows = 0;
        let offMap = 0;
        for (const r of rawRows) {
          const key = r.raw === "" || r.raw === null ? null : r.raw;
          const mm = v.match.find(
            (x) => x.key === key || (x.key !== null && String(x.key) === key),
          );
          if (!mm) {
            bad(`no match entry for ${key}`);
            continue;
          }
          if (mm.rows !== r.n) bad(`match rows ${key} ${mm.rows} vs SQL ${r.n}`);
          const member = !s.members || s.members.includes(r.id as string);
          const expectOutside = s.members !== undefined && r.id !== null && !member;
          if (expectOutside) outsideRows += r.n as number;
          else if (r.kind !== "matched") offMap += Number(r.n);
          if (Boolean(mm.outside) !== expectOutside)
            bad(`outside flag for ${key} is ${mm.outside}`);
          const expectRegion =
            r.kind === "matched" && member && engIds.has(r.id as string) ? r.id : null;
          if (mm.region !== expectRegion)
            bad(`match region for ${key} ${mm.region} vs ${expectRegion}`);
        }
        const notes = [...html.matchAll(/<p class="hm-map-note">([\s\S]*?)<\/p>/g)].map(
          (x) => x[1] as string,
        );
        const outNote = notes.find((n) => n.startsWith("Outside "));
        const offNote = notes.find((n) => n.startsWith("Not on the map"));
        const offRows = Number(
          /: ([\d,]+) rows?/.exec(offNote ?? "")?.[1]?.replaceAll(",", "") ?? 0,
        );
        if (offRows !== offMap)
          bad(`Not on the map note rows ${offRows} vs SQL ${offMap} :: ${offNote}`);
        if (outsideRows > 0) {
          const nrows = Number(
            /: ([\d,]+) rows?/.exec(outNote ?? "")?.[1]?.replaceAll(",", "") ?? -1,
          );
          if (nrows !== outsideRows)
            bad(`Outside note rows ${nrows} vs SQL ${outsideRows} :: ${outNote}`);
        } else if (outNote) bad(`unexpected Outside note ${outNote}`);
        const remoteExpected = (REMOTE[s.id] ?? []).filter((id) => engIds.has(id));
        const remoteNote = notes.find((n) => n.startsWith("Not drawn, outside the frame"));
        if (remoteExpected.length > 0 && !remoteNote) bad(`no remote note for ${remoteExpected}`);
        if (remoteExpected.length === 0 && remoteNote) bad(`unexpected remote note ${remoteNote}`);
        const lis = [...html.matchAll(/<li[^>]*data-hm-r="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g)].map(
          (x) => ({
            id: x[1] as string,
            color: /hm-bg-([a-z0-9-]+)/.exec(x[2] as string)?.[1] ?? null,
          }),
        );
        if (lis.map((l) => l.id).join() !== v.regions.map((g) => g.id).join())
          bad(
            "bar list order " +
              lis.map((l) => l.id).join() +
              " vs data " +
              v.regions.map((g) => g.id).join(),
          );
        const dots = [
          ...html.matchAll(/<g class="hm-dot" data-hm-r="([^"]+)"[^>]*>([\s\S]*?)<\/g>/g),
        ].map((x) => ({
          id: x[1] as string,
          body: x[2] as string,
          color: /class="hm-dot-v hm-s-([a-z0-9-]+)"/.exec(x[2] as string)?.[1] ?? null,
          hollow: /hm-dot-v hm-nodata/.test(x[2] as string),
          at: /d="M([-\d.]+) ([-\d.]+)h0"/.exec(x[2] as string),
        }));
        const shapes = [
          ...html.matchAll(/<path id="[^"]*" d="([^"]*)" data-hm-r="([^"]+)"([^>]*)>/g),
        ].map((x) => ({
          id: x[2] as string,
          d: x[1] as string,
          color: /hm-f-([a-z0-9-]+)/.exec(x[3] as string)?.[1] ?? null,
        }));
        const vb = /class="hm-map-layer hm-map-dots" viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(html);
        const syms = [...html.matchAll(/<circle [^>]*data-hm-r="([^"]+)"/g)].map(
          (x) => x[1] as string,
        );
        for (const g of v.regions) {
          const isDot = DOTS.has(g.id);
          const remote = remoteExpected.includes(g.id);
          const layers = Math.max(
            1,
            (html.match(/class="hm-map-layer hm-map-dots"/g) ?? []).length,
          );
          const nd = dots
            .filter((x) => x.id === g.id)
            .slice(0, Math.ceil(dots.filter((x) => x.id === g.id).length / layers));
          if (dots.filter((x) => x.id === g.id).length % layers !== 0)
            bad(`${g.id} dot count not a multiple of layers`);
          const ns = shapes.filter((x) => x.id === g.id && x.d !== "");
          const li = lis.find((l) => l.id === g.id);
          if (!li) bad(`${g.id} missing from bar list`);
          if (s.shape === "symbols") {
            const want = remote || typeof g.value !== "number" || g.value <= 0 ? 0 : 1;
            const symLayers = Math.max(
              1,
              (html.match(/class="hm-map-layer hm-map-symbols"/g) ?? []).length,
            );
            if (syms.filter((x) => x === g.id).length / symLayers !== want)
              bad(`${g.id} symbols ${syms.filter((x) => x === g.id).length} want ${want}`);
            continue;
          }
          if (isDot && ns.length > 0) bad(`${g.id} drawn as a shape too`);
          if (isDot && !remote && nd.length !== 1) bad(`${g.id} dots ${nd.length}`);
          if (isDot && remote && nd.length !== 0) bad(`${g.id} remote but dotted`);
          const NAMES: Record<string, string> = {
            SJM: "Svalbard and Jan Mayen",
            BVT: "Bouvet Island",
            SHN: "Saint Helena",
            CCK: "Cocos (Keeling) Islands",
            HMD: "Heard Island and McDonald Islands",
            ASM: "American Samoa",
            GUM: "Guam",
            TKL: "Tokelau",
            WSM: "Samoa",
            TUV: "Tuvalu",
            ABW: "Aruba",
            BES: "Bonaire, Sint Eustatius and Saba",
            CUW: "Curaçao",
            GUF: "French Guiana",
            REU: "Réunion",
          };
          if (remote && !(remoteNote ?? "").includes(NAMES[g.id] ?? "??"))
            bad(`${g.id} not named in remote note: ${remoteNote}`);
          if (!remote && (remoteNote ?? "").includes(`: ${NAMES[g.id] ?? "??"}`))
            bad(`${g.id} drawn but named in remote note`);
          if (
            (outNote ?? "").length > 0 &&
            remote &&
            v.match.some((mm) => mm.region === g.id && mm.outside)
          )
            bad(`${g.id} remote but counted outside`);
          if (!isDot && nd.length > 0) bad(`${g.id} shape country has a dot`);
          if (!isDot && ns.length !== (remote ? 0 : 1)) bad(`${g.id} shapes ${ns.length}`);
          if (s.shape !== "symbols" && typeof g.value === "number") {
            const want = sqlClass(g.value);
            if (g.class !== want) bad(`${g.id} class ${g.class} vs SQL ${want}`);
            const colour = li?.color ?? null;
            const seen = colourOf.get(want);
            if (seen === undefined) colourOf.set(want, colour);
            else if (seen !== colour)
              bad(`${g.id} SQL class ${want} drawn as ${colour} and ${seen}`);
            for (const x of ns)
              if (x.color !== colour) bad(`${g.id} shape fill ${x.color} vs bar row ${colour}`);
          }
          for (const x of nd) {
            if (x.hollow !== (g.class === undefined))
              bad(`${g.id} hollow ${x.hollow} class ${g.class}`);
            if (!x.hollow && x.color !== li?.color)
              bad(`${g.id} dot colour ${x.color} vs bar row ${li?.color}`);
            if (vb && x.at) {
              const [px, py] = [Number(x.at[1]), Number(x.at[2])];
              if (px < 0 || py < 0 || px > Number(vb[1]) || py > Number(vb[2]))
                bad(`${g.id} dot at ${px},${py} outside viewBox ${vb[1]}x${vb[2]}`);
            }
          }
          if (li && g.class === undefined && li.color !== null)
            bad(`${g.id} no-class row has bar colour ${li.color}`);
        }
        if (new Set(colourOf.values()).size !== colourOf.size)
          bad(`distinct SQL classes share a colour: ${JSON.stringify([...colourOf])}`);
        for (const x of dots) if (!engIds.has(x.id)) bad(`dot for ${x.id} which has no region row`);
        (info as Record<string, unknown>)[tag] = {
          window: v.window,
          empty: v.empty,
          regions: v.regions.length,
          layers: (html.match(/class="hm-map-layer hm-map-dots"/g) ?? []).length,
          dots: [...new Set(dots.map((x) => x.id + (x.hollow ? "(hollow)" : "")))].join(" "),
          notes,
          remote: remoteExpected,
        };
      }
    }
  }
  db.close();
  expect(info.code).toBe(0);
  expect(problems).toEqual([]);
}, 600_000);
