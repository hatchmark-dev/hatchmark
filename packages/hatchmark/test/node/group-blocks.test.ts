import { afterAll, describe, expect, it } from "vitest";
import { loadAt, removeProjects, run, writeExample } from "./fixture.js";

afterAll(removeProjects);

const PERIOD = { asOf: "2026-10-31", range: "last_12_months", compare: "previous_period" };
const KPIS = [
  { type: "kpi", metric: "revenue", sparkline: true },
  { type: "kpi", metric: "orders" },
  { type: "kpi", metric: "refund_rate" },
];
const LINE = { type: "line", metrics: ["revenue"], grain: "month", split: "region", span: 9 };
const BARS = { type: "bar", metrics: ["revenue"], by: "channel", orientation: "horizontal" };
const TABLE = { type: "table", by: ["region"], metrics: ["revenue", "orders"] };

describe("group blocks end to end", () => {
  it("keep the numbers, ids and order of the blocks, and carry the groups in the data", async () => {
    const grouped = {
      title: "Grouped",
      period: PERIOD,
      blocks: [
        LINE,
        { type: "group", span: 3, direction: "column", blocks: KPIS },
        {
          type: "group",
          card: false,
          blocks: [BARS, { type: "group", direction: "column", blocks: [{ ...KPIS[1] }, BARS] }],
        },
        TABLE,
      ],
    };
    const flat = {
      title: "Flat",
      period: PERIOD,
      blocks: [LINE, ...KPIS, BARS, { ...KPIS[1] }, BARS, TABLE],
    };
    const root = await writeExample({}, { flat, grouped });
    const { project, diagnostics } = await loadAt(root);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const a = await run(root, project, "flat");
    const b = await run(root, project, "grouped");
    expect(b.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(b.data?.blocks).toEqual(a.data?.blocks);
    expect(a.data?.layoutGroups).toBeUndefined();
    expect(b.data?.layoutGroups).toEqual([
      { span: 3, direction: "column", card: true, blocks: ["kpi_1", "kpi_2", "kpi_3"] },
      {
        span: 12,
        direction: "row",
        card: false,
        blocks: [
          "bar_4",
          { span: 12, direction: "column", card: false, blocks: ["kpi_5", "bar_6"] },
        ],
      },
    ]);
  }, 60_000);
});
