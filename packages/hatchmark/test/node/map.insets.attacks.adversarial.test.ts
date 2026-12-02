import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { combinedState, type SegmentData, stateKey } from "../../src/compiler/index.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const PERIOD = { asOf: "2026-06-30", range: "month_to_date", compare: "none" };
const INSETS: Record<string, string[]> = {
  "us-states": ["AK", "HI", "PR"],
  "us-counties": ["AK", "HI", "PR"],
  "france-regions": ["FR-971", "FR-972", "FR-973", "FR-974", "FR-976"],
  "japan-prefectures": ["JP-47"],
};

type Key = [geo: string, raw: string, inset: string | null];
const KEYS: Key[] = [
  ...["CA", "California", "06", "6", "Texas", "ME"].map((r): Key => ["us-states", r, null]),
  ...["Hawaii", "hawaii", "HI", "hi", "15", "US-HI", "Hawai'i", "Hawaiʻi", " HAWAII "].map(
    (r): Key => ["us-states", r, "HI"],
  ),
  ...["Alaska", "AK", "02", "2"].map((r): Key => ["us-states", r, "AK"]),
  ...["Puerto Rico", "PR", "72"].map((r): Key => ["us-states", r, "PR"]),
  ...["06037", "6037", "36061"].map((r): Key => ["us-counties", r, null]),
  ...["02013", "2013", "02270", "2270", "02261"].map((r): Key => ["us-counties", r, "AK"]),
  ...["15001", "15005"].map((r): Key => ["us-counties", r, "HI"]),
  ["us-counties", "72001", "PR"],
  ...["FR-IDF", "Île-de-France"].map((r): Key => ["france-regions", r, null]),
  ...["Guadeloupe", "971", "GP", "FR-GP"].map((r): Key => ["france-regions", r, "FR-971"]),
  ...["Guyane", "French Guiana", "GF", "FR-GF", "973"].map(
    (r): Key => ["france-regions", r, "FR-973"],
  ),
  ...["La Réunion", "974"].map((r): Key => ["france-regions", r, "FR-974"]),
  ...["Mayotte", "FR-YT"].map((r): Key => ["france-regions", r, "FR-976"]),
  ...["JP-13", "Tokyo"].map((r): Key => ["japan-prefectures", r, null]),
  ...["Okinawa", "沖縄県", "47", "JP-47"].map((r): Key => ["japan-prefectures", r, "JP-47"]),
];

const RETIRED = ["02270", "2270", "02261"];

type Case = { name: string; geo: string; rows: [date: string, region: string, status: string][] };
const CASES: Case[] = [
  ...KEYS.filter(([, , inset]) => inset !== null).map(
    ([geo, raw]): Case => ({
      name: geo + " named by " + JSON.stringify(raw) + " only in 2024",
      geo,
      rows: [
        ["2026-06-02", KEYS.find(([g, , i]) => g === geo && i === null)?.[1] as string, "paid"],
        ["2024-03-02", raw, "paid"],
      ],
    }),
  ),
  {
    name: "us-states inset rows only under a refunded status",
    geo: "us-states",
    rows: [
      ["2026-06-02", "CA", "paid"],
      ["2026-06-03", "Hawaii", "refunded"],
      ["2026-06-03", "PR", "refunded"],
    ],
  },
  {
    name: "us-states inset row with a NULL date",
    geo: "us-states",
    rows: [
      ["2026-06-02", "CA", "paid"],
      ["", "HI", "paid"],
    ],
  },
  {
    name: "us-states inset row dated after the as-of",
    geo: "us-states",
    rows: [
      ["2026-06-02", "CA", "paid"],
      ["2027-01-03", "AK", "paid"],
    ],
  },
  {
    name: "us-states NULL, empty and unmatched beside CA",
    geo: "us-states",
    rows: [
      ["2026-06-02", "CA", "paid"],
      ["2026-06-02", "", "paid"],
      ["2026-06-02", "Narnia", "paid"],
    ],
  },
  {
    name: "us-states only a territory the map does not draw",
    geo: "us-states",
    rows: [
      ["2026-06-02", "Guam", "paid"],
      ["2026-06-02", "GU", "paid"],
    ],
  },
  {
    name: "us-counties only retired codes",
    geo: "us-counties",
    rows: [
      ["2025-06-02", "02270", "paid"],
      ["2025-06-02", "09001", "paid"],
    ],
  },
  {
    name: "us-states only unmatched and empty",
    geo: "us-states",
    rows: [
      ["2026-06-02", "", "paid"],
      ["2026-06-02", "Narnia", "paid"],
    ],
  },
  {
    name: "us-counties Alaska only through retired codes",
    geo: "us-counties",
    rows: [
      ["2026-06-02", "06037", "paid"],
      ["2025-06-02", "02270", "paid"],
      ["2025-06-02", "02261", "paid"],
    ],
  },
];

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
  await oracle.run("CREATE TABLE k (geo VARCHAR, raw VARCHAR, inset VARCHAR)");
  for (const [g, r, i] of KEYS)
    await oracle.run(
      "INSERT INTO k VALUES ('" +
        g +
        "', '" +
        r.replaceAll("'", "''") +
        "', " +
        (i === null ? "NULL" : "'" + i + "'") +
        ")",
    );
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

async function expected(c: Case): Promise<string[] | undefined> {
  await oracle.run("CREATE OR REPLACE TABLE s (d VARCHAR, region VARCHAR, status VARCHAR)");
  for (const [d, r, st] of c.rows)
    await oracle.run(
      "INSERT INTO s VALUES ('" + d + "', '" + r.replaceAll("'", "''") + "', '" + st + "')",
    );
  const [count] = (await oracle.rows(
    "SELECT count(*) AS named FROM s JOIN k ON k.geo = '" +
      c.geo +
      "' AND k.raw = s.region WHERE k.raw NOT IN (" +
      RETIRED.map((r) => "'" + r + "'").join(", ") +
      ")",
  )) as { named: number }[];
  if (count?.named === 0) return undefined;
  const used = (
    await oracle.rows(
      "SELECT DISTINCT k.inset FROM s JOIN k ON k.geo = '" +
        c.geo +
        "' AND k.raw = s.region WHERE k.inset IS NOT NULL",
    )
  ).map((r) => r.inset);
  const hidden = (INSETS[c.geo] ?? []).filter((i) => !used.includes(i));
  return hidden.length === 0 ? undefined : hidden;
}

const csv = (rows: Case["rows"]) =>
  ["d,region,status", ...rows.map(([d, r, s]) => [d, JSON.stringify(r), s].join(","))].join("\n");
const mapBlock = (geo: string, extra: Record<string, unknown> = {}) => ({
  type: "map",
  id: "m",
  geo,
  region: "region",
  value: "orders",
  ...extra,
});
const files = (rows: Case["rows"], dashboard: Record<string, unknown>) => ({
  "hatchmark.yaml": {
    ...PROJECT_DEFAULTS,
    name: "insets",
    sources: { s: { type: "csv", path: "s.csv" } },
  },
  "s.csv": csv(rows),
  "segments/big.yaml": { label: "Big", filters: [{ column: "status", op: "eq", value: "paid" }] },
  "metrics/orders.yaml": metric({
    type: "aggregate",
    table: "s",
    time: "d",
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "paid" }],
  }),
  "dashboards/m.yaml": { title: "Insets", period: PERIOD, ...dashboard },
});
const mapOf = (data: DashboardData) =>
  data.blocks.find((b): b is MapData => b.type === "map" && b.id === "m");

describe("hidden insets against a DuckDB oracle of the rule", () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const { root, project } = await writeProject(files(c.rows, { blocks: [mapBlock(c.geo)] }));
      const out = await run(root, project, "m");
      const m = out.data && mapOf(out.data);
      expect(m, JSON.stringify(out.diagnostics)).toBeDefined();
      expect(m?.hiddenInsets).toEqual(await expected(c));
    }, 30_000);
  }
});

describe("every built state hides the same insets", () => {
  it("period presets, custom ranges, segment, single and multiple selects, combined sets", async () => {
    const rows: Case["rows"] = [
      ["2026-06-02", "CA", "paid"],
      ["2026-06-03", "Texas", "refunded"],
      ["2025-02-03", "Hawaii", "paid"],
      ["2026-06-10", "15", "refunded"],
    ];
    const { root } = await writeProject(
      files(rows, {
        filters: [
          {
            type: "period",
            id: "period",
            options: [{ to_date: "month" }, { last: 90, unit: "day" }],
            default: { to_date: "month" },
          },
          { type: "segment", id: "segs", segments: ["big"] },
          { type: "select", id: "region", column: "region", multiple: true },
          { type: "select", id: "status", column: "status" },
        ],
        blocks: [mapBlock("us-states"), mapBlock("us-states", { id: "y", shape: "symbols" })],
      }),
    );
    const built = await buildProject(root);
    expect(built.code, JSON.stringify(built.report).slice(0, 2000)).toBe(0);
    const page = await readFile(path.join(root, "dist", "m", "index.html"), "utf8");
    const seg = readSegments(
      JSON.parse(
        /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s.exec(page)?.[1] ??
          "null",
      ),
    ) as SegmentData;
    const want = await expected({ name: "", geo: "us-states", rows });
    const seen: [string, unknown][] = [];
    for (const [k, s] of Object.entries(seg.states)) {
      for (const b of s.data.blocks)
        if (b.type === "map") seen.push([k + " " + b.id, (b as MapData).hiddenInsets]);
      for (const [pk, p] of Object.entries(s.periods?.presets ?? {}))
        seen.push([k + " " + pk, mapOf(p)?.hiddenInsets]);
      if (s.periods?.custom) {
        for (const range of [
          { start: "2025-02-03", end: "2025-03-01" },
          { start: "2026-06-01", end: "2026-07-01" },
        ]) {
          seen.push([
            k + " " + range.start,
            mapOf(customRangeDashboard(s.periods.custom, s.periods.filter, range))?.hiddenInsets,
          ]);
        }
      }
    }
    const options = seg.selects?.find((s) => s.id === "region")?.options ?? [];
    for (const set of [options.slice(0, 2), options.slice(1)]) {
      const state = combinedState(
        seg.combine as NonNullable<SegmentData["combine"]>,
        stateKey([[], []], ""),
        { region: set.map((o) => o.key) },
        { region: set.map((o) => o.value) },
      );
      seen.push(["combined " + set.map((o) => o.key), state && mapOf(state.data)?.hiddenInsets]);
    }
    expect(seen.length).toBeGreaterThan(40);
    expect(seen.filter(([, h]) => JSON.stringify(h) !== JSON.stringify(want))).toEqual([]);
  }, 60_000);
});
