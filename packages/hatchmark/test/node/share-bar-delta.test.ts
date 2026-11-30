import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const period = { asOf: "2026-03-31", range: "year_to_date", compare: "none" };
const csv = (parts: (number | null)[]) =>
  "method,region,amount\n" + parts.map((v, i) => `M${i + 1},West,${v ?? ""}\n`).join("");
const block = (id: string, name: string, extra = {}) => ({
  type: "bar",
  id,
  metrics: [name],
  split: "method",
  ...extra,
});

async function probe(
  parts: (number | null)[],
  blocks: Record<string, unknown>[] = [block("mix", "amount")],
) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Payments",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": csv(parts),
    "metrics/amount.yaml": metric({
      label: "Amount",
      type: "aggregate",
      aggregate: "sum",
      column: "amount",
      table: "orders",
    }),
    "metrics/fallback.yaml": metric({
      label: "Fallback",
      type: "sql",
      sql: "coalesce(sum(amount), 99)",
      additive: true,
      table: "orders",
    }),
    "dashboards/d.yaml": { title: "Payment mix", period, blocks },
  });
  const { data, diagnostics } = await run(fixture.root, fixture.project, "d");
  if (!data) throw new Error(JSON.stringify(diagnostics));
  const bars = data.blocks.flatMap((b) => (b.type === "bar" ? [b] : []));
  const file = path.join(fixture.root, "data/orders.csv");
  const sql = await Oracle.open();
  try {
    const [oracle] = await sql.rows(
      `SELECT CAST(sum(amount) AS DOUBLE) AS total,
       CAST(coalesce(sum(amount) FILTER(WHERE method IN ('M6','M7')), 99) AS DOUBLE) AS tail,
       CAST(min(amount) AS DOUBLE) AS smallest
       FROM read_csv('${file}')`,
    );
    return { data, bars, diagnostics, oracle };
  } finally {
    sql.close();
  }
}

it("preserves a genuine nonzero integer grand total after cancellation", async () => {
  const result = await probe(
    [2_000_000_000_000, -1_999_999_999_999],
    [block("mix", "amount"), block("ordinary", "amount", { by: "region", stack: true })],
  );
  expect(result.oracle?.total).toBe(1);
  expect(result.bars.map((bar) => bar.totals)).toEqual([[1], [1]]);
});

it("warns about negative split values even when folded under a positive Other", async () => {
  const result = await probe([500, 400, 300, 200, 100, 10, -5]);
  expect(result.oracle?.smallest).toBe(-5);
  expect(result.bars[0]?.series.at(-1)?.values).toEqual([5]);
  expect(result.diagnostics.map((d) => d.code)).toContain("HM4061");
});

it("uses the same SQL-over-folded-rows behavior as a pie for a fallback metric", async () => {
  const result = await probe(
    [500, 400, 300, 200, 150, 10, null],
    [block("mix", "fallback"), { type: "pie", id: "pie", metric: "fallback", by: "method" }],
  );
  expect(result.oracle?.tail).toBe(10);
  const pie = result.data.blocks.find((item) => item.type === "pie");
  if (pie?.type !== "pie") throw new Error("pie did not compile");
  expect(pie.other?.value).toBe(10);
  expect(result.bars[0]?.series.at(-1)?.values).toEqual([10]);
});

it("keeps the synthetic Other outside series groups", async () => {
  const result = await probe(
    [500, 400, 300, 200, 100, 10, 5],
    [
      block("mix", "amount", {
        groups: [{ label: "Selected", series: ["Other (2 more)", "M1"] }],
      }),
    ],
  );
  expect(result.bars[0]?.series.at(-1)?.key).toBe("amount~other");
  expect(result.bars[0]?.series.at(-1)?.group).toBeUndefined();
});

it("keeps a cent left after cancelling billions and still shows shares", async () => {
  const result = await probe(
    [12_000_000_000, -11_999_999_999.99],
    [block("mix", "amount"), block("ordinary", "amount", { by: "region", stack: true })],
  );
  const total = Number(result.oracle?.total);
  expect(total).toBeCloseTo(0.01, 6);
  const shown = Number(total.toPrecision(15));
  expect(result.bars.map((bar) => bar.totals)).toEqual([[shown], [shown]]);
  expect(result.bars[0]?.series[0]?.share?.[0]).toBeCloseTo(12_000_000_000 / total, 0);
});

it("keeps a float-noise total but shows no shares of it", async () => {
  const result = await probe([0.1, 0.2, -0.3]);
  expect(result.oracle?.total).not.toBe(0);
  expect(result.bars[0]?.totals?.[0]).not.toBe(0);
  expect(result.bars[0]?.series.flatMap((s) => s.share ?? [])).toEqual([null, null, null]);
});
