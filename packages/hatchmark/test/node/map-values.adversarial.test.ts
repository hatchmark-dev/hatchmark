import { readFile } from "node:fs/promises";
import path from "node:path";
import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, run, writeProject } from "./fixture.js";

const ORDERS = [
  "d,state,amount,status",
  "2026-06-02,CA,100,paid",
  "2026-06-03,CA,50,refunded",
  "2026-06-04,TX,80,paid",
  "2026-06-05,TX,20,paid",
  "2026-06-06,Narnia,10,paid",
  "2026-06-06,TX,30,paid",
].join("\n");
const PAYMENTS = [
  "d,state,volume,approved",
  "2026-06-02,CA,1000,1",
  "2026-06-03,CA,500,0",
  "2026-06-04,NY,700,1",
  "2026-06-05,NY,300,1",
].join("\n");

function project(blocks: unknown[], period: unknown) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Values",
      sources: { o: { type: "csv", path: "o.csv" }, p: { type: "csv", path: "p.csv" } },
    },
    "o.csv": ORDERS,
    "p.csv": PAYMENTS,
    "metrics/revenue.yaml": metric(
      {
        label: "Revenue",
        type: "aggregate",
        table: "o",
        time: "d",
        aggregate: "sum",
        column: "amount",
      },
      { type: "currency", currency: "USD" },
    ),
    "metrics/volume.yaml": metric({
      label: "Volume",
      type: "aggregate",
      table: "p",
      time: "d",
      aggregate: "sum",
      column: "volume",
    }),
    "metrics/approved.yaml": metric({
      type: "aggregate",
      table: "p",
      time: "d",
      aggregate: "sum",
      column: "approved",
    }),
    "metrics/payments.yaml": metric({
      type: "aggregate",
      table: "p",
      time: "d",
      aggregate: "count",
    }),
    "metrics/auth_rate.yaml": {
      label: "Authorization rate",
      type: "ratio",
      numerator: "approved",
      denominator: "payments",
      format: { type: "percent" },
      better: "up",
    },
    "dashboards/m.yaml": { title: "M", period, blocks },
  });
}

const map = (id: string, spec: Record<string, unknown>) => ({
  type: "map",
  id,
  geo: "us-states",
  region: "state",
  ...spec,
});
const JUNE = { asOf: "2026-06-30", range: "month_to_date", compare: "none" };
const ONE_DAY = {
  asOf: "2026-06-30",
  range: { start: "2026-06-06", end: "2026-06-07" },
  compare: "none",
};
const reading = (m: MapData | undefined) => ({
  regions: m?.regions.map((r) => [r.id, r.value]),
  total: m?.total ?? null,
});

afterAll(removeProjects);

describe("map values over two sources", () => {
  it("never reports a region that a later metric draws as not on the map", async () => {
    const { root, project: p } = await project(
      [
        map("sw", { values: ["revenue", "volume"] }),
        map("rates", { values: ["revenue", "auth_rate"] }),
      ],
      JUNE,
    );
    const out = await run(root, p, "m");
    const blocks = (out.data?.blocks ?? []) as MapData[];
    for (const sw of blocks) {
      const drawn = new Set(sw.values?.flatMap((v) => v.regions.map((r) => r.id)));
      expect(drawn.has("NY"), sw.id).toBe(true);
      expect(
        sw.match.filter((m) => m.region === null).map((m) => m.key),
        sw.id,
      ).not.toContain("NY");
    }
    const hm5041 = out.diagnostics.filter((d) => d.code === "HM5041").map((d) => d.message);
    for (const message of hm5041) expect(message).not.toContain('"NY"');
    expect((await buildProject(root)).code).toBe(0);
    const html = await readFile(path.join(root, "dist", "m", "index.html"), "utf8");
    const notes = [...html.matchAll(/<p class="hm-map-note">(.*?)<\/p>/g)].map((n) => n[1]);
    for (const note of notes) expect(note).not.toMatch(/\bNY\b/);
  }, 60000);

  it("gives each metric its own empty window", async () => {
    const { root, project: p } = await project(
      [
        map("vol_first", { values: ["volume", "revenue"] }),
        map("rev_first", { values: ["revenue", "volume"] }),
        map("vol", { value: "volume" }),
        map("rev", { value: "revenue" }),
      ],
      ONE_DAY,
    );
    const by = Object.fromEntries(
      ((await run(root, p, "m")).data?.blocks ?? []).map((b) => [b.id, b as MapData]),
    );
    expect(reading(by.rev)).toEqual({ regions: [["TX", 30]], total: 30 });
    expect(reading(by.vol)).toEqual({ regions: [], total: null });
    for (const sw of [by.vol_first, by.rev_first]) {
      for (const v of sw?.values ?? []) {
        expect(reading({ ...(sw as MapData), ...v }), `${sw?.id} ${v.metric}`).toEqual(
          reading(by[v.metric === "volume" ? "vol" : "rev"]),
        );
      }
    }
  }, 60000);
});
