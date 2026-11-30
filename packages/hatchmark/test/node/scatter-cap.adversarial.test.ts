import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ScatterData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const CAP = 5000;
const pad = (i: number) => String(i).padStart(5, "0");
const sum = (column: string, label: string) =>
  metric({ type: "aggregate", label, table: "sales", time: "at", aggregate: "sum", column });

async function build(header: string, rows: string[], block: Record<string, unknown>) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Scatter cap attack",
      timezone: "America/New_York",
      sources: { sales: { type: "csv", path: "sales.csv" } },
    },
    "sales.csv": `${header}\n${rows.join("\n")}\n`,
    "metrics/orders.yaml": metric({
      type: "aggregate",
      label: "Orders",
      table: "sales",
      time: "at",
      aggregate: "count",
    }),
    ...(header.includes("units") ? { "metrics/units.yaml": sum("units", "Units") } : {}),
    "metrics/amount.yaml": sum("amount", "Amount"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-11-05", range: "month_to_date", compare: "none" },
      blocks: [{ id: "s", type: "scatter", by: "market", ...block }],
    },
  });
  const result = await run(fixture.root, fixture.project, "d");
  return {
    b: result.data?.blocks[0] as ScatterData,
    codes: result.diagnostics.map((d) => d.code),
    csv: path.join(fixture.root, "sales.csv"),
  };
}

describe("scatter cap and ties against SQL", () => {
  it("a decimal tie at the 5,000th point keeps the name that sorts first", async () => {
    const rows = Array.from(
      { length: CAP - 1 },
      (_, i) => `2026-11-01T15:00:00Z,M${pad(i + 1)},${1001 + i}.00,1`,
    );
    rows.push(
      "2026-11-01T15:00:00Z,t9,0.30,1",
      "2026-11-01T15:00:00Z,t10,0.10,1",
      "2026-11-01T16:00:00Z,t10,0.20,0",
    );
    const { b, codes, csv } = await build("at,market,amount,units", rows, {
      x: "units",
      y: "amount",
    });
    const oracle = await Oracle.open();
    const totals = await oracle.rows(
      `SELECT market, sum(CAST(amount AS DECIMAL(18,2)))::VARCHAR AS y FROM read_csv('${csv}', all_varchar = true)
       WHERE market IN ('t9', 't10') GROUP BY market ORDER BY market`,
    );
    oracle.close();
    expect(totals).toEqual([
      { market: "t10", y: "0.30" },
      { market: "t9", y: "0.30" },
    ]);
    expect(b.points).toHaveLength(CAP);
    expect(b.omittedCategories).toBe(1);
    expect(codes).toContain("HM5022");
    const kept = b.points.map((p) => p.key);
    expect(kept.at(-1)).toBe("t9");
    expect(kept).not.toContain("t10");
  });

  it("colour pairs past the cap keep the 5,000 largest, as SQL ranks them", async () => {
    const rows: string[] = [];
    let n = 0;
    for (let i = 0; i < (CAP + 200) / 2; i++) {
      for (const channel of ["Retail", "Web"]) {
        rows.push(
          `2026-11-0${1 + (n % 3)}T15:00:00Z,K${pad(i)},${(7 * n + 13) % 100003}.25,${1 + (i % 7)},${channel}`,
        );
        n++;
      }
    }
    const { b, codes, csv } = await build("at,market,amount,units,channel", rows, {
      x: "units",
      y: "amount",
      color: "channel",
    });
    const oracle = await Oracle.open();
    const sql = await oracle.rows(
      `SELECT market, channel, sum(CAST(units AS BIGINT))::DOUBLE AS x, sum(CAST(amount AS DECIMAL(18,2)))::DOUBLE AS y
       FROM read_csv('${csv}', all_varchar = true) GROUP BY market, channel ORDER BY y DESC, market, channel`,
    );
    oracle.close();
    expect(sql).toHaveLength(CAP + 200);
    expect(b.points.map((p) => `${p.key}|${p.color}|${p.x}|${p.y}`)).toEqual(
      sql.slice(0, CAP).map((r) => `${r.market}|${r.channel}|${r.x}|${r.y}`),
    );
    expect(b.omittedCategories).toBe(200);
    expect(codes).toContain("HM5022");
  });

  const TIES: Record<string, string[]> = {
    "same day": [
      "2026-11-01T15:00:00Z,t9,0.3",
      "2026-11-01T15:00:00Z,t10,0.1",
      "2026-11-01T16:00:00Z,t10,0.2",
    ],
    "spread over days": [
      "2026-11-02T15:00:00Z,t9,0.3",
      "2026-11-01T15:00:00Z,t10,0.1",
      "2026-11-03T16:00:00Z,t10,0.2",
    ],
    "three decimals": [
      "2026-11-01T15:00:00Z,t9,0.300",
      "2026-11-01T15:00:00Z,t10,0.105",
      "2026-11-02T16:00:00Z,t10,0.195",
    ],
    "ten tenths": [
      "2026-11-01T15:00:00Z,t9,1.0",
      ...Array.from({ length: 10 }, (_, i) => `2026-11-0${1 + (i % 4)}T1${i}:00:00Z,t10,0.1`),
    ],
    "exponent notation": [
      "2026-11-01T15:00:00Z,t9,3e-1",
      "2026-11-01T15:00:00Z,t10,1e-1",
      "2026-11-02T16:00:00Z,t10,2e-1",
    ],
  };
  for (const [name, rows] of Object.entries(TIES)) {
    it(`equal totals rank by name, float noise aside: ${name}`, async () => {
      const all = await build("at,market,amount", rows, { x: "orders", y: "amount" });
      expect(all.b.points.map((p) => p.key)).toEqual(["t9", "t10"]);
      const one = await build("at,market,amount", rows, { x: "orders", y: "amount", limit: 1 });
      expect(one.b.points.map((p) => p.key)).toEqual(["t9"]);
    });
  }
});
