import { describe, expect, it } from "vitest";
import { cardWidth, LAYOUTS } from "../../src/render/page.js";
import { renderMarkdown, textCardHeight } from "../../src/render/text.js";
import { checkReferences } from "../../src/spec/index.js";
import { textMetrics } from "../../src/spec/text.js";
import { fixedHeightChart } from "../../src/spec/text-fit.js";
import { projectFrom } from "./helpers.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const line = (span = 8) => ({ type: "line", metrics: ["revenue"], grain: "month", span });
const text = (markdown: string, extra: Record<string, unknown> = {}) => ({
  type: "text",
  markdown,
  span: 4,
  ...extra,
});
const LAT =
  "revenue moved as the spring catalog reached more stores in the West and the Midwest, while orders held steady.";
const bullets = (n: number, s = LAT) =>
  Array.from({ length: n }, (_, i) => `- Point ${i + 1}: ${s}`).join("\n");
const codes = (blocks: unknown[], code: string) =>
  checkReferences(
    projectFrom({ dashboards: { sales: { title: "Sales", period: PERIOD, blocks } } }),
  ).filter((d) => d.code === code);
const inner = (span: number) => cardWidth(LAYOUTS[1], span) - 34;

describe("text block attacks", () => {
  it("HM5051 estimates CJK prose by its wrapped lines, not as one line (Chromium: 410 px at span 4)", () => {
    const cjk = "売上は前月から大きく伸びました。".repeat(36);
    expect(textCardHeight(cjk, "note", inner(4), "Notes", 16)).toBeGreaterThan(366);
    expect(codes([line(8), text(cjk, { title: "Notes" })], "HM5051")).toHaveLength(1);
  });

  it("HM5051 does not drop the rest of an item after a word wider than the card (Chromium: 304 px at 1280, 412 px at 1024)", () => {
    const urls = Array.from(
      { length: 6 },
      (_, i) =>
        `- https://data.example.com/exports/2026/orders_by_region_q${i}.csv shows revenue moved in the West.`,
    ).join("\n");
    expect(textCardHeight(urls, "note", inner(4), "Notes", 16)).toBeGreaterThanOrEqual(300);
  });

  it("HM5051 counts a title that wraps (Chromium: 394 px beside a 366 px chart)", () => {
    const title =
      "What moved in October across every region, channel and merchant tier, and why the West led the growth while the Midwest held steady";
    expect(codes([line(8), text(bullets(5), { title })], "HM5051")).toHaveLength(1);
  });

  it("HM5051 stays silent beside cards whose height depends on the data", () => {
    const kpis = [
      { type: "kpi", metric: "revenue" },
      { type: "kpi", metric: "orders" },
      text(bullets(5), { span: 6 }),
      { type: "kpi", metric: "avg_order_value" },
    ];
    expect(codes(kpis, "HM5051")).toEqual([]);
    const narrow = [
      { type: "kpi", metric: "revenue", span: 2 },
      { type: "kpi", metric: "orders", span: 2 },
      { type: "kpi", metric: "revenue", span: 2, title: "Revenue again" },
      { type: "kpi", metric: "orders", span: 2, title: "Orders again" },
      text(
        "Revenue moved as the spring catalog reached more stores in the West and the Midwest, while orders held steady through the month and refunds stayed flat across every channel we track, with returns lower than usual and support tickets down for the third month running.",
      ),
    ];
    expect(codes(narrow, "HM5051")).toEqual([]);
    const bars = [
      { type: "bar", metrics: ["revenue"], by: "region", orientation: "horizontal", span: 8 },
      text(bullets(8), { title: "Notes" }),
    ];
    expect(codes(bars, "HM5051")).toEqual([]);
    for (const other of [
      { type: "line", metrics: ["revenue"], grain: "month", split: "region", span: 8 },
      { type: "bar", metrics: ["revenue"], grain: "month", split: "region", span: 8 },
      { type: "pie", metric: "revenue", by: "region", span: 8 },
      { type: "map", value: "revenue", region: "state", geo: "us-states", span: 8 },
    ]) {
      expect(codes([other, text(bullets(8), { title: "Notes" })], "HM5051"), other.type).toEqual(
        [],
      );
    }
  });

  it("reads a split from built series as well as from the spec", () => {
    expect(fixedHeightChart({ type: "line", series: [{ key: "revenue" }] })).toBe(true);
    expect(fixedHeightChart({ type: "line", series: [{ key: "revenue:West" }] })).toBe(false);
  });

  it("HM5051 still warns beside fixed-height charts", () => {
    for (const chart of [
      line(8),
      { type: "bar", metrics: ["revenue"], grain: "month", span: 8 },
      { type: "area", metrics: ["revenue"], grain: "month", span: 8 },
      { type: "bar", metrics: ["revenue", "orders"], by: "region", span: 8 },
    ]) {
      expect(
        codes([chart, text(bullets(8), { title: "Notes" })], "HM5051"),
        chart.type,
      ).toHaveLength(1);
    }
  });

  it("HM5051 leaves every row with a table to build, even when a KPI is shorter than the text", () => {
    const blocks = [
      { type: "kpi", metric: "revenue", span: 3 },
      text("Revenue held steady across the West.", { title: "Notes", span: 4 }),
      { type: "table", metrics: ["revenue"], by: ["status"], span: 5 },
    ];
    expect(codes(blocks, "HM5051")).toEqual([]);
  });

  it("HM5051 leaves a table row to build, where the table's rows are known", () => {
    const blocks = [
      { type: "table", metrics: ["revenue"], by: ["status"], span: 8 },
      text(bullets(5), { title: "Notes" }),
    ];
    expect(codes(blocks, "HM5051")).toEqual([]);
  });

  it("check and render agree on what is a reference", () => {
    expect(codes([text("Write \\{{not_a_metric}} to insert a value.")], "HM2003")).toEqual([]);
    const split = "Revenue was {{revenue\n\n}} this month.";
    const rendered = renderMarkdown(split, () => "VALUE");
    const diagnosed = codes([text(split)], "HM2007").length > 0;
    expect(diagnosed || !rendered.includes("{{")).toBe(true);
    const stray = "Smile :-]( {{revenue}} ) and See ]({{revenue}}).";
    expect(renderMarkdown(stray, () => "VALUE")).not.toContain("{{");
    expect(codes([text(stray)], "HM2007")).toEqual([]);
    const across = "Use an opening bracket [ when editing.\n\nThe final figure was ]({{revenue}}).";
    expect(renderMarkdown(across, () => "VALUE")).toContain("VALUE");
    expect(textMetrics(across)).toEqual(["revenue"]);
    const bold = "**Note [see** below](x {{revenue}}) for detail.";
    expect(renderMarkdown(bold, () => "VALUE")).toContain("VALUE");
    expect(textMetrics(bold)).toEqual(["revenue"]);
    for (const gap of ["\r\n\r\n", "\r\r", "\n\u00A0\n", "\n \t\n", "\n- "]) {
      const split = `Use [ when editing.${gap}The figure was ]({{revenue}}).`;
      expect(
        renderMarkdown(split, () => "VALUE"),
        JSON.stringify(gap),
      ).toContain("VALUE");
      expect(textMetrics(split), JSON.stringify(gap)).toEqual(["revenue"]);
    }
    expect(textMetrics("A [link\r\nacross a line](/{{revenue}}) stays a link.")).toEqual([]);
  });

  it("HM5055: a comparison reference to a metric whose KPI compares differently", () => {
    const blocks = [
      { type: "kpi", metric: "revenue", compare: "previous_year" },
      text("Revenue moved {{revenue.change_pct}} and {{revenue.change}}."),
    ];
    expect(codes(blocks, "HM5055").map((d) => d.message)).toEqual([
      '"{{revenue.change_pct}}" compares with the page\'s previous_period, but the KPI of revenue (block 0) compares with previous_year, so they show different changes',
    ]);
    expect(codes([blocks[0], text("Revenue was {{revenue}}.")], "HM5055")).toEqual([]);
  });

  it("a link to a path stays on the same site", () => {
    expect(renderMarkdown("[c](/\\evil.example)", () => "")).not.toContain("href");
  });
});
