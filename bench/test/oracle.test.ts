import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { COLUMNS } from "../src/dataset.ts";
import { computeOracle } from "../src/oracle.ts";

const dir = mkdtempSync(join(tmpdir(), "bench-oracle-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("computeOracle", () => {
  it("counts only the 12-month window and splits out EMEA", async () => {
    const file = join(dir, "orders.csv");
    writeFileSync(
      file,
      [
        COLUMNS.join(","),
        "1,2025-10-31 23:59:59,C1,France,EMEA,Direct,Home,paid,1000.00",
        "2,2025-11-01 00:00:00,C1,France,EMEA,Direct,Home,paid,10.10",
        "3,2026-03-01 12:00:00,C2,United States,Americas,Email,Home,paid,20.20",
        "4,2026-03-02 12:00:00,C3,United States,Americas,Email,Home,refunded,5.00",
        "5,2026-10-31 23:59:59,C4,Germany,EMEA,Social,Home,refunded,7.00",
        "6,2026-11-01 00:00:00,C4,Germany,EMEA,Social,Home,paid,500.00",
        "",
      ].join("\n"),
    );
    const oracle = await computeOracle(file);
    expect(oracle.rows).toBe(6);
    expect(oracle.amountTotal).toBeCloseTo(1542.3, 6);
    expect(oracle.all).toEqual({
      revenue: 30.3,
      orders: 2,
      aov: 15.15,
      refundRate: 0.5,
      topCountry: { name: "United States", revenue: 20.2, orders: 1 },
      channelRevenue: [20.2, 10.1],
      monthlyRevenueByRegion: [
        [0, 0, 0, 0, 20.2, 0, 0, 0, 0, 0, 0, 0],
        [10.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      ],
    });
    expect(oracle.emea).toEqual({
      revenue: 10.1,
      orders: 1,
      aov: 10.1,
      refundRate: 0.5,
      topCountry: { name: "France", revenue: 10.1, orders: 1 },
      channelRevenue: [10.1],
      monthlyRevenueByRegion: [[10.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
    });
  });
});
