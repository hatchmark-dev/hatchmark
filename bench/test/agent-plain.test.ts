import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseOrders } from "../src/agent/orders.ts";
import { gradingWindows, shownNumbers, showsValue, weeklyRevenue } from "../src/agent/page.ts";
import { PLAIN_BUILD, PLAIN_PROMPTS } from "../src/agent/plain.ts";
import { TASKS } from "../src/agent/tasks.ts";
import { setupCsv } from "../src/agent-setup.ts";

const work = mkdtempSync(join(tmpdir(), "agent-plain-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("shown numbers", () => {
  it("reads currency, separators, compact units and percents at their display precision", () => {
    const shown = shownNumbers("Revenue $982K, orders 10,665, refund rate 6.1%, week $20,539.18");
    expect(showsValue(shown, 982_100.01)).toBe(true);
    expect(showsValue(shown, 983_000)).toBe(false);
    expect(showsValue(shown, 10_665)).toBe(true);
    expect(showsValue(shown, 0.0613, true)).toBe(true);
    expect(showsValue(shown, 0.0613)).toBe(false);
    expect(showsValue(shown, 20_539.18)).toBe(true);
    expect(showsValue(shown, 20_539.2)).toBe(false);
  });

  it("accepts a half-cent value rounded either way to the dollar", () => {
    expect(showsValue(shownNumbers("$13,214"), 13_213.5)).toBe(true);
    expect(showsValue(shownNumbers("$13,213"), 13_213.5)).toBe(true);
  });
});

describe("grading windows and weeks", () => {
  const orders = parseOrders(setupCsv(2_000));

  it("uses the last 12 calendar months of the data and the whole dataset", () => {
    const [last, all] = gradingWindows(orders);
    const latest =
      orders
        .map((o) => o.orderedAt)
        .sort()
        .at(-1) ?? "";
    expect((last?.end ?? "") > latest).toBe(true);
    expect(last?.start.endsWith("-01")).toBe(true);
    expect(all?.start).toBe("");
  });

  it("sums paid revenue per Monday- and Sunday-start week", () => {
    const paid = orders.filter((o) => o.status === "paid").reduce((s, o) => s + o.cents, 0) / 100;
    for (const start of [0, 1] as const) {
      const weeks = weeklyRevenue(orders, start);
      const total = [...weeks.values()].reduce((s, v) => s + v, 0);
      expect(total).toBeCloseTo(paid, 2);
      for (const week of weeks.keys())
        expect(new Date(`${week}T00:00:00Z`).getUTCDay()).toBe(start);
    }
  });
});

describe("plain projects", () => {
  it("has a plain prompt for every task", () => {
    expect(Object.keys(PLAIN_PROMPTS).sort()).toEqual(TASKS.map((t) => t.id).sort());
  });

  it("reports the fix-check task's three errors one at a time", () => {
    const dir = join(work, "fix");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data/orders.csv"), setupCsv(500));
    let build = PLAIN_BUILD.replace('source: "data/orders.csv"', 'source: "data/order.csv"')
      .replace('column: "amount"', 'column: "amout"')
      .replace('{ type: "kpi", metric: "orders" }', '{ type: "kpi", metric: "order" }');
    const errorOf = () => {
      writeFileSync(join(dir, "build.mjs"), build);
      return spawnSync(process.execPath, ["build.mjs"], { cwd: dir, encoding: "utf8" }).stderr;
    };
    expect(errorOf()).toContain("source file not found: data/order.csv");
    build = build.replace("data/order.csv", "data/orders.csv");
    expect(errorOf()).toContain('metric revenue: column "amout" is not in data/orders.csv');
    build = build.replace('"amout"', '"amount"');
    expect(errorOf()).toContain('unknown metric "order"');
  });
});
