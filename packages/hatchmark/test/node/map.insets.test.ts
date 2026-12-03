import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, KpiData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { US_STATE_ENTRIES } from "@hatchmark/render/geo/aliases-us.js";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, describe, expect, it } from "vitest";
import { runAll } from "../../src/cli/commands/build.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { readsRawSql } from "../../src/compiler/plan.js";
import { runDashboard } from "../../src/compiler/run.js";
import { usedGeographies } from "../../src/geo/index.js";
import { createDatabaseStore, createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import {
  buildProject,
  loadAt,
  metric,
  Oracle,
  removeProjects,
  run,
  writeProject,
} from "./fixture.js";

const PERIOD = { asOf: "2026-06-30", range: "month_to_date", compare: "none" };

const orders = metric({
  type: "aggregate",
  table: "s",
  time: "d",
  aggregate: "count",
  filters: [{ column: "status", op: "eq", value: "paid" }],
});

async function dashboard(csv: string[], blocks: unknown[], extra: Record<string, unknown> = {}) {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Insets",
      sources: { s: { type: "csv", path: "s.csv" }, v: { type: "csv", path: "v.csv" } },
    },
    "s.csv": csv.join("\n"),
    "v.csv": ["d,region", "2025-01-02,PR", "2026-06-03,CA"].join("\n"),
    "metrics/orders.yaml": orders,
    "metrics/visits.yaml": metric({ type: "aggregate", table: "v", time: "d", aggregate: "count" }),
    "dashboards/m.yaml": { title: "Insets", period: PERIOD, blocks, ...extra },
  });
  return { root, project };
}

async function maps(csv: string[], blocks: unknown[], extra: Record<string, unknown> = {}) {
  const { root, project } = await dashboard(csv, blocks, extra);
  const out = await run(root, project, "m");
  if (out.data === undefined) throw new Error(JSON.stringify(out.diagnostics));
  return out.data;
}

const map = (id: string, geo: string, extra: Record<string, unknown> = {}) => ({
  type: "map",
  id,
  geo,
  region: "region",
  value: "orders",
  ...extra,
});

const html = (data: DashboardData) => renderFragment(data, undefined, usedGeographies(data.blocks));
const block = (data: DashboardData, id: string) =>
  data.blocks.find((b): b is MapData => b.type === "map" && b.id === id) as MapData;
const viewBox = (page: string, id: string) =>
  page.split(`data-hm-map="${id}"`)[1]?.match(/class="hm-map-svg[^"]*" viewBox="([^"]+)"/)?.[1];

const US = [
  "d,region,status",
  "2026-06-02,CA,paid",
  "2026-06-03,Texas,paid",
  "2026-06-04,NY,paid",
  "2026-06-04,TX,paid",
  "2026-05-10,Alaska,paid",
  "2026-06-05,HI,refunded",
  "2026-06-06,Guam,paid",
];

describe("insets the data never names", () => {
  afterAll(removeProjects);

  it("hides an inset with no rows at all, and keeps one that is empty this period or under the metric's filter", async () => {
    const data = await maps(US, [map("m", "us-states")]);
    const m = block(data, "m");
    expect(m.hiddenInsets).toEqual(["PR"]);
    expect(m.regions.map((r) => r.id)).not.toContain("AK");
    const page = html(data);
    expect(page).not.toContain('id="hm-m-PR"');
    expect(page).toContain('id="hm-m-AK"');
    expect(page).toContain('id="hm-m-HI"');
    expect(page).not.toContain("Puerto Rico");
    expect(viewBox(page, "m")).toBe("0 0 975 610");
    const runtime = JSON.parse(
      /<script type="application\/json">(.*?)<\/script>/s.exec(page)?.[1] ?? "{}",
    ) as { regions: Record<string, unknown> };
    expect(Object.keys(runtime.regions)).toContain("AK");
    expect(Object.keys(runtime.regions)).not.toContain("PR");
  });

  it("agrees with plain SQL over the source's rows", async () => {
    const db = await Oracle.open();
    try {
      await db.run("CREATE TABLE s (d DATE, region VARCHAR, status VARCHAR)");
      await db.run(
        `INSERT INTO s VALUES ${US.slice(1)
          .map((l) => l.split(","))
          .map(([d, r, s]) => `(DATE '${d}', '${r}', '${s}')`)
          .join(",")}`,
      );
      await db.run(
        "CREATE TABLE k AS SELECT * FROM (VALUES ('Alaska', 'AK'), ('AK', 'AK'), ('HI', 'HI'), ('Hawaii', 'HI'), ('PR', 'PR'), ('Puerto Rico', 'PR')) t(key, inset)",
      );
      const named = await db.rows(
        "SELECT DISTINCT k.inset FROM s JOIN k ON s.region = k.key ORDER BY 1",
      );
      const expected = ["AK", "HI", "PR"].filter((i) => !named.some((r) => r.inset === i));
      expect(block(await maps(US, [map("m", "us-states")]), "m").hiddenInsets).toEqual(expected);
    } finally {
      db.close();
    }
  });

  it("does not let a dashboard filter decide: a select filter that leaves an inset empty keeps it", async () => {
    const data = await maps(US, [map("m", "us-states")], {
      filters: [
        { type: "select", id: "region", column: "region", multiple: true, default: ["Texas"] },
      ],
    });
    const m = block(data, "m");
    expect(m.regions.map((r) => r.id)).toEqual(["TX"]);
    expect(m.hiddenInsets).toEqual(["PR"]);
  });

  it("drops every inset the data never names and crops the frame to the rest", async () => {
    const data = await maps(
      ["d,region,status", "2026-06-02,CA,paid", "2026-06-03,FL,paid"],
      [map("m", "us-states"), map("s", "us-states", { shape: "symbols" })],
    );
    expect(block(data, "m").hiddenInsets).toEqual(["AK", "HI", "PR"]);
    const page = html(data);
    for (const id of ["m", "s"]) {
      expect(viewBox(page, id)).toBe("0 0 975 585");
      for (const inset of ["AK", "HI", "PR"]) expect(page).not.toContain(`id="hm-${id}-${inset}"`);
    }
    expect(page).not.toMatch(/<rect x="10" y="478"/);
  });

  it("keeps every inset when no row names a region at all", async () => {
    const empty = await maps(["d,region,status", "2026-06-02,,paid"], [map("m", "us-states")]);
    expect(block(empty, "m").hiddenInsets).toBeUndefined();
    const unmatched = await maps(
      ["d,region,status", "2026-06-02,Narnia,paid"],
      [map("m", "us-states")],
    );
    expect(block(unmatched, "m").hiddenInsets).toBeUndefined();
  });

  it("keeps an inset another metric of the map reads rows for", async () => {
    const data = await maps(
      ["d,region,status", "2026-06-02,CA,paid"],
      [map("m", "us-states", { value: undefined, values: ["orders", "visits"] })],
    );
    expect(block(data, "m").hiddenInsets).toEqual(["AK", "HI"]);
  });

  it("leaves out the tiles of insets the data never names, and keeps the others", async () => {
    const data = await maps(US, [map("t", "us-states", { shape: "tiles", tile: "hex" })]);
    expect(block(data, "t").hiddenInsets).toEqual(["PR"]);
    const page = html(data);
    expect(page).not.toContain('data-hm-r="PR"');
    expect(page).toContain('data-hm-r="AK"');
    expect(page).toContain('data-hm-r="HI"');
    const kept = await maps(
      [...US, "2024-02-01,PR,paid"],
      [map("t", "us-states", { shape: "tiles", tile: "hex" })],
    );
    expect(block(kept, "t").hiddenInsets).toBeUndefined();
    expect(html(kept)).toContain('data-hm-r="PR"');
  });

  it("shows the No data key only while a drawn region lacks data", async () => {
    const states = US_STATE_ENTRIES.map((s) => s.usps).filter(
      (id) => !["AS", "GU", "MP", "PR", "VI"].includes(id),
    );
    const rows = (ids: string[]) => [
      "d,region,status",
      ...ids.map((id) => `2026-06-02,${id},paid`),
    ];
    for (const extra of [{ shape: "tiles", tile: "hex" }, {}]) {
      const full = await maps(rows(states), [map("t", "us-states", extra)]);
      expect(block(full, "t").hiddenInsets).toEqual(["PR"]);
      expect(html(full)).not.toContain("hm-map-none");
      const gap = await maps(rows(states.filter((id) => id !== "WY")), [
        map("t", "us-states", extra),
      ]);
      expect(html(gap)).toContain("hm-map-none");
    }
  });

  it("works per inset on us-counties: an inset stays while any of its counties has rows", async () => {
    const data = await maps(
      [
        "d,region,status",
        "2026-06-02,06037,paid",
        "2026-06-02,36061,paid",
        "2024-03-02,72001,paid",
      ],
      [map("c", "us-counties")],
    );
    const c = block(data, "c");
    expect(c.hiddenInsets).toEqual(["AK", "HI"]);
    expect(c.regions.map((r) => r.id).sort()).toEqual(["06037", "36061"]);
    const page = html(data);
    expect(page).toContain('id="hm-c-72001"');
    expect(page).toContain('id="hm-c-72153"');
    expect(page).not.toMatch(/id="hm-c-02\d{3}"/);
    expect(page).not.toMatch(/id="hm-c-15\d{3}"/);
  }, 30_000);

  it("counts a retired county code toward its state's inset", async () => {
    const data = await maps(
      ["d,region,status", "2026-06-02,06037,paid", "2025-05-10,02261,old"],
      [map("c", "us-counties")],
    );
    expect(block(data, "c").hiddenInsets).toEqual(["HI", "PR"]);
  }, 30_000);

  it("runs a raw SQL metric again for each dashboard of a build, against the staged copy", async () => {
    const block = { type: "kpi", id: "k", metric: "adjusted", compare: "none" };
    const period = { asOf: "2026-06-30", range: "all_time", compare: "none" };
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Raw SQL",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": "n,region\n1,CA\n2,TX\n",
      "metrics/adjusted.yaml": metric({ table: "s", type: "sql", additive: false, sql: "sum(n)" }),
      "dashboards/a.yaml": { title: "A", period, blocks: [block] },
      "dashboards/b.yaml": { title: "B", period, blocks: [block] },
    });
    const { project } = await loadAt(root);
    let raw = 0;
    const ran: number[] = [];
    const built = await runAll(
      root,
      project,
      project.config.spec as NonNullable<typeof project.config.spec>,
      {
        createExecutor: async (options) => {
          const executor = await createDuckDbExecutor(options);
          const many = executor.executeMany?.bind(executor);
          return {
            ...executor,
            execute(query, context) {
              if (readsRawSql(query)) raw++;
              return executor.execute(query, context);
            },
            ...(many === undefined
              ? {}
              : {
                  executeMany(query, contexts) {
                    if (readsRawSql(query)) raw += contexts.length;
                    return many(query, contexts);
                  },
                }),
          };
        },
        runDashboard: async (p, name, executor, now) => {
          const before = raw;
          const out = await runDashboard(p, name, executor, now);
          ran.push(raw - before);
          return out;
        },
      },
      false,
      [],
      createDatabaseStore({ root, env: {} }),
    );
    expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(built.pages.map((p) => (p.data.blocks[0] as KpiData).value)).toEqual([3, 3]);
    expect(ran[0]).toBeGreaterThan(0);
    expect(ran).toEqual([ran[0], ran[0]]);
  });

  it("works on france-regions and japan-prefectures", async () => {
    const data = await maps(
      [
        "d,region,status",
        "2026-06-02,FR-IDF,paid",
        "2025-11-02,FR-973,paid",
        "2026-06-02,JP-13,paid",
        "2026-06-02,JP-27,paid",
      ],
      [map("f", "france-regions"), map("j", "japan-prefectures")],
    );
    expect(block(data, "f").hiddenInsets).toEqual(["FR-971", "FR-972", "FR-974", "FR-976"]);
    expect(block(data, "j").hiddenInsets).toEqual(["JP-47"]);
    const page = html(data);
    expect(page).toContain('id="hm-f-FR-973"');
    for (const id of ["FR-971", "FR-972", "FR-974", "FR-976"])
      expect(page).not.toContain(`id="hm-f-${id}"`);
    expect(page).not.toContain('id="hm-j-JP-47"');
    const okinawa = await maps(
      ["d,region,status", "2026-06-02,JP-13,paid", "2020-01-01,Okinawa,paid"],
      [map("j", "japan-prefectures")],
    );
    expect(block(okinawa, "j").hiddenInsets).toBeUndefined();
    expect(html(okinawa)).toContain('id="hm-j-JP-47"');
  });

  it("hides the same insets in every period preset and custom range of a built page", async () => {
    const { root } = await dashboard(US, [map("m", "us-states")], {
      filters: [
        {
          type: "period",
          id: "period",
          options: [{ to_date: "month" }, { last: 90, unit: "day" }],
          default: { to_date: "month" },
        },
      ],
    });
    expect((await buildProject(root)).code).toBe(0);
    const page = await readFile(path.join(root, "dist", "m", "index.html"), "utf8");
    const payload = JSON.parse(
      /<script type="application\/json" data-hm-periods>(.*?)<\/script>/s.exec(page)?.[1] ?? "{}",
    ) as PeriodData;
    const presets = Object.values(payload.presets ?? {});
    expect(presets.length).toBeGreaterThan(0);
    for (const preset of presets) expect(block(preset, "m").hiddenInsets).toEqual(["PR"]);
    const custom = payload.custom as NonNullable<PeriodData["custom"]>;
    for (const [start, end] of [
      ["2026-06-01", "2026-07-01"],
      ["2026-06-20", "2026-07-01"],
      ["2026-05-10", "2026-06-01"],
    ] as const) {
      const m = customRangeDashboard(custom, payload.filter, { start, end }).blocks?.[0] as MapData;
      expect(m.hiddenInsets, start).toEqual(["PR"]);
    }
  });
});
