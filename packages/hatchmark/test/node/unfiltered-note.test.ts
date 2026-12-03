import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

const ROWS = `CREATE TABLE orders (day DATE, region VARCHAR, channel VARCHAR, amount INTEGER);
INSERT INTO orders VALUES ('2026-06-01', 'West', 'Social', 5), ('2026-06-02', 'East', 'Search', 7);
CREATE TABLE visits (day DATE, channel VARCHAR, n INTEGER);
INSERT INTO visits VALUES ('2026-06-01', 'Social', 3), ('2026-06-02', 'Search', 4);`;

const PERIOD = { asOf: "2026-06-30", range: "all_time", compare: "none" };

async function page(dashboard: Record<string, unknown>) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Notes",
      timezone: "UTC",
      sources: {
        orders: { type: "duckdb", path: "shop.duckdb", table: "orders" },
        visits: { type: "duckdb", path: "shop.duckdb", table: "visits" },
      },
    },
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      aggregate: "sum",
      table: "orders",
      column: "amount",
      time: "day",
    }),
    "metrics/visits.yaml": metric({
      type: "aggregate",
      aggregate: "sum",
      table: "visits",
      column: "n",
      time: "day",
    }),
    "dashboards/d.yaml": { title: "D", period: PERIOD, ...dashboard },
  });
  const db = await DuckDBInstance.create(path.join(root, "shop.duckdb"));
  const connection = await db.connect();
  try {
    await connection.run(ROWS);
  } finally {
    connection.closeSync();
    db.closeSync();
  }
  const out = path.join(root, "out");
  const { code, report } = await buildProject(root, ["--out", out]);
  expect(code, JSON.stringify(report)).toBe(0);
  return readFile(path.join(out, "d", "index.html"), "utf8");
}

function cardOf(html: string, title: string): string {
  const at = html.indexOf(`>${title}</`);
  expect(at, title).toBeGreaterThan(0);
  const start = Math.max(
    html.lastIndexOf("<section", at),
    html.lastIndexOf('<div class="hm-kpi"', at),
  );
  const end = html.indexOf("</section>", at);
  const kpiEnd = html.indexOf('<div class="hm-kpi"', at);
  return html.slice(start, kpiEnd > 0 && kpiEnd < end ? kpiEnd : end);
}

const notes = (html: string) =>
  [...html.matchAll(/<p class="hm-unfiltered">([^<]*)<\/p>/g)].map((m) => m[1]);

describe("a card that a select filter of the page leaves as it is says so", {
  timeout: 60_000,
}, () => {
  for (const multiple of [false, true]) {
    it(`notes the cards whose source lacks the column of a ${multiple ? "multiple" : "single"} select`, async () => {
      const html = await page({
        filters: [
          { type: "select", id: "region", column: "region", ...(multiple ? { multiple } : {}) },
        ],
        blocks: [
          { type: "kpi", id: "rev", metric: "revenue", title: "Revenue" },
          { type: "kpi", id: "vis", metric: "visits", title: "Visits" },
          { type: "line", id: "trend", metrics: ["visits"], grain: "day", title: "Visits by day" },
          {
            type: "table",
            id: "tab",
            metrics: ["revenue"],
            by: ["channel"],
            title: "Revenue by channel",
          },
          { type: "text", id: "words", markdown: "Visits: {{ visits }}" },
        ],
      });
      expect(notes(cardOf(html, "Revenue"))).toEqual([]);
      expect(notes(cardOf(html, "Revenue by channel"))).toEqual([]);
      expect(notes(cardOf(html, "Visits"))).toEqual(["Not filtered by Region"]);
      expect(notes(cardOf(html, "Visits by day"))).toEqual(["Not filtered by Region"]);
      expect(notes(html)).toHaveLength(2);
    });
  }

  it("names every select a card ignores, by its label", async () => {
    const html = await page({
      filters: [
        { type: "select", id: "region", column: "region", label: "Sales region" },
        { type: "select", id: "channel", column: "channel" },
      ],
      blocks: [
        { type: "kpi", id: "rev", metric: "revenue", title: "Revenue" },
        { type: "line", id: "trend", metrics: ["visits"], grain: "day", title: "Visits by day" },
      ],
    });
    expect(notes(cardOf(html, "Revenue"))).toEqual([]);
    expect(notes(cardOf(html, "Visits by day"))).toEqual(["Not filtered by Sales region"]);
  });

  it("adds no note for a pick, which has no control on the page", async () => {
    const html = await page({
      blocks: [
        { type: "bar", id: "bars", metrics: ["revenue"], by: "region", title: "Revenue by region" },
        { type: "kpi", id: "rev", metric: "revenue", title: "Revenue" },
        { type: "line", id: "trend", metrics: ["visits"], grain: "day", title: "Visits by day" },
      ],
    });
    expect(html).toMatch(/data-hm-picks?[ =>]/);
    expect(notes(html)).toEqual([]);
  });
});
