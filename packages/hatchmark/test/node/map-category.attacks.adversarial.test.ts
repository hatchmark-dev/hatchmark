import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const SPELLINGS: Record<string, string[]> = {
  CA: ["CA", "California", "ca"],
  TX: ["TX", "Texas"],
  NY: ["NY", "New York"],
  ...Object.fromEntries(
    "FL WA OR NV AZ CO UT NM ID MT ND SD NE KS OK MN IA MO AR LA WI IL MI IN OH KY TN MS AL GA"
      .split(" ")
      .map((id) => [id, [id]]),
  ),
  WY: ["WY"],
};
const UNMATCHED = ["Atlantis", "Narnia"];
const STATUSES = "Active Blocked Closed Draft Expired Frozen Granted Held Idle Joined".split(" ");
const CHANNELS = ["Email", "Social"];

function csv(seed: number): string {
  const rand = rng(seed);
  const keys = [
    ...Object.values(SPELLINGS)
      .flat()
      .filter((k) => k !== "WY"),
    ...UNMATCHED,
    "",
  ];
  const lines = ["state,status,channel,amount"];
  for (let i = 0; i < 900; i++) {
    const key = keys[Math.floor(rand() * keys.length)] as string;
    const status =
      rand() < 0.08 ? "" : (STATUSES[Math.floor(rand() ** 2 * STATUSES.length)] as string);
    const channel = CHANNELS[Math.floor(rand() * CHANNELS.length)] as string;
    lines.push(`${key},${status},${channel},${(rand() * 100).toFixed(2)}`);
  }
  lines.push("WY,,Email,1", "WY,,Social,2");
  return `${lines.join("\n")}\n`;
}

const ORACLE_KEYS = Object.entries(SPELLINGS)
  .flatMap(([id, keys]) => keys.map((k) => `('${k}', '${id}')`))
  .join(",");

interface Expected {
  regions: Map<string, string | null>;
  split: number;
  key: { label: string; slot: number; regions: number }[];
}

async function expected(db: Oracle, where: string): Promise<Expected> {
  const chosen = await db.rows(`
    WITH joined AS (SELECT k.id, s.status FROM s JOIN k ON s.state = k.key WHERE ${where}),
    counted AS (
      SELECT id, status, count(*) AS n FROM joined WHERE status IS NOT NULL GROUP BY id, status
    ),
    ranked AS (
      SELECT id, status, row_number() OVER (PARTITION BY id ORDER BY n DESC, status) AS r,
        count(*) OVER (PARTITION BY id) AS kinds
      FROM counted
    )
    SELECT DISTINCT j.id, r.status, coalesce(r.kinds, 0) AS kinds
    FROM joined j LEFT JOIN ranked r ON r.id = j.id AND r.r = 1`);
  const regions = new Map(chosen.map((r) => [String(r.id), (r.status as string | null) ?? null]));
  const counts = new Map<string, number>();
  for (const status of regions.values()) {
    if (status !== null) counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const own = ranked.length > 8 ? ranked.slice(0, 7) : ranked;
  const rest = ranked.slice(own.length);
  return {
    regions,
    split: chosen.filter((r) => Number(r.kinds) > 1).length,
    key: [
      ...own.map(([label, n], i) => ({ label, slot: i + 1, regions: n })),
      ...(rest.length === 0
        ? []
        : [
            {
              label: `Other (${rest.length} more)`,
              slot: 0,
              regions: rest.reduce((n, [, c]) => n + c, 0),
            },
          ]),
    ],
  };
}

function drawn(map: MapData): Map<string, string | null> {
  return new Map(
    map.regions.map((g) => [
      g.id,
      g.category === undefined ? null : (map.categories?.[g.category]?.label ?? null),
    ]),
  );
}

describe.each([3, 17, 543])("category map against plain SQL (seed %i)", (seed) => {
  let db: Oracle | undefined;
  let map: MapData | undefined;
  let filtered: MapData | undefined;
  let warnings: string[] = [];

  beforeAll(async () => {
    const file = csv(seed);
    const block = { type: "map", id: "status", geo: "us-states", region: "state", value: "status" };
    const period = { asOf: "2026-06-30", range: "all_time", compare: "none" };
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Category maps",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": file,
      "metrics/revenue.yaml": metric({
        type: "aggregate",
        table: "s",
        aggregate: "sum",
        column: "amount",
      }),
      "dashboards/m.yaml": { title: "Maps", period, blocks: [block] },
      "dashboards/f.yaml": {
        title: "Filtered",
        period,
        filters: [{ type: "select", id: "channel", column: "channel", default: "Email" }],
        blocks: [block],
      },
    });
    const out = await run(root, project, "m");
    if (out.data === undefined) throw new Error(JSON.stringify(out.diagnostics));
    warnings = out.diagnostics.map((d) => d.code);
    map = out.data.blocks.find((b): b is MapData => b.type === "map");
    filtered = (await run(root, project, "f")).data?.blocks.find(
      (b): b is MapData => b.type === "map",
    );
    db = await Oracle.open();
    await db.run("CREATE TABLE s (state VARCHAR, status VARCHAR, channel VARCHAR, amount DOUBLE)");
    const text = (v: string | undefined) => (v === undefined || v === "" ? "NULL" : `'${v}'`);
    const values = file
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => {
        const [state, status, channel, amount] = line.split(",");
        return `(${text(state)}, ${text(status)}, ${text(channel)}, ${amount})`;
      });
    await db.run(`INSERT INTO s VALUES ${values.join(",")}`);
    await db.run("CREATE TABLE k (key VARCHAR, id VARCHAR)");
    await db.run(`INSERT INTO k VALUES ${ORACLE_KEYS}`);
  });

  afterAll(async () => {
    db?.close();
    await removeProjects();
  });

  it("colours every region by the value most of its rows have, over all its spellings", async () => {
    const want = await expected(db as Oracle, "true");
    expect(drawn(map as MapData)).toEqual(want.regions);
  });

  it("keys the values most regions first, with Other past eight", async () => {
    const want = await expected(db as Oracle, "true");
    expect(map?.categories?.map(({ label, slot, regions }) => ({ label, slot, regions }))).toEqual(
      want.key,
    );
  });

  it("draws a region whose rows are all blank as no data", () => {
    const wyoming = map?.regions.find((g) => g.id === "WY");
    expect(wyoming).toEqual({ id: "WY", value: null });
  });

  it("warns when a region's rows disagree", async () => {
    const want = await expected(db as Oracle, "true");
    expect(want.split).toBeGreaterThan(0);
    expect(warnings).toContain("HM4096");
  });

  it("lists unmatched and blank region keys in the match report, never on the map", async () => {
    const rows = await (db as Oracle).rows(
      "SELECT state, count(*) AS n FROM s WHERE state IS NULL OR state NOT IN (SELECT key FROM k) GROUP BY state",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const entry = map?.match.find((m) => m.key === (row.state ?? null));
      expect(entry?.region).toBeNull();
      expect(entry?.rows).toBe(Number(row.n));
    }
    expect(map?.regions.every((g) => Object.hasOwn(SPELLINGS, g.id))).toBe(true);
  });

  it("narrows rows by the page's select filter before each region takes a value", async () => {
    const want = await expected(db as Oracle, "s.channel = 'Email'");
    expect(drawn(filtered as MapData)).toEqual(want.regions);
  });
});
