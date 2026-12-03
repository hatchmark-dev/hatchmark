import { readFile } from "node:fs/promises";
import path from "node:path";
import * as page from "@hatchmark/render/page.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import type { Diagnostic } from "../../src/diagnostics/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { TEXT_TOLERANCE, textFitHeight, textFits } from "../../src/spec/text-fit.js";
import { buildProject, metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const REGIONS = ["West", "Midwest", "Northeast", "South", "Pacific"];

function orders(): string {
  const lines = ["order_id,ordered_at,region,status,amount"];
  let id = 0;
  for (let month = 1; month <= 12; month++) {
    for (let day = 1; day <= 28; day += 3) {
      for (const region of REGIONS) {
        id++;
        const at = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T12:00:00Z`;
        lines.push(
          `${id},${at},${region},${id % 9 === 0 ? "refunded" : "paid"},${40 + ((id * 37) % 200)}`,
        );
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const base = { type: "aggregate", table: "orders", time: "ordered_at" };
const line = (span = 8, height?: string) => ({
  type: "line",
  metrics: ["revenue"],
  grain: "month",
  span,
  ...(height === undefined ? {} : { height }),
});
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

function project(files: Record<string, unknown>) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Fit",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": orders(),
    "metrics/revenue.yaml": metric(
      { ...base, label: "Revenue", aggregate: "sum", column: "amount" },
      { type: "currency", currency: "USD" },
    ),
    "metrics/orders.yaml": metric({ ...base, label: "Orders", aggregate: "count" }),
    ...files,
  });
}

async function fits(blocks: unknown[], nav = false): Promise<Diagnostic[]> {
  const sales = { title: "Sales", period: PERIOD, blocks };
  const written = await project({
    "dashboards/sales.yaml": sales,
    ...(nav
      ? { "dashboards/refunds.yaml": { ...sales, title: "Refunds", blocks: [line(12)] } }
      : {}),
  });
  const built = await run(written.root, written.project, "sales");
  return built.diagnostics.filter((d) => d.code === "HM5051");
}

describe("HM5051 at build beside charts, measured as drawn at the card's width", () => {
  it("warns when a text card is taller than the charts in its row, never when alone in its row", async () => {
    const tall = Array.from(
      { length: 7 },
      (_, i) =>
        `- Point ${i + 1}: revenue moved {{revenue.change_pct}} as the spring catalog reached more stores in the West and the Midwest, while orders held steady.`,
    ).join("\n");
    const beside = await fits([line(8), text(tall, { title: "Notes" })]);
    expect(beside).toHaveLength(1);
    expect(beside[0]).toMatchObject({ severity: "warning", pointer: "/blocks/1/markdown" });
    expect(beside[0]?.message).toMatch(
      /^this text card is about \d+ px tall at 1280 px, taller than the 366 px cards in its row, so it stretches the row$/,
    );
    expect(beside[0]?.help).toBe(
      "shorten it, widen it (span 4 now), or move it to its own row with span: 12",
    );
    expect(await fits([line(6), text(tall, { title: "Notes", span: 6 })])).toEqual([]);
    expect(await fits([text(tall, { span: 12 }), line(12)])).toEqual([]);
    expect(await fits([line(8), text("Revenue was **{{revenue}}**.")])).toEqual([]);
  });

  it("counts the readout a narrow line chart draws above its plot", async () => {
    const notes = text(bullets(6), { title: "Notes" });
    expect(textFitHeight(notes.markdown, "note", 4, "Notes")).toBeGreaterThan(366 + TEXT_TOLERANCE);
    for (const nav of [false, true]) {
      expect(await fits([line(4), notes, line(4)], nav), `nav ${nav}`).toEqual([]);
    }
    const taller = await fits([line(4), text(bullets(8), { title: "Notes" }), line(4)]);
    expect(taller).toHaveLength(1);
    expect(taller[0]?.message).toMatch(/taller than the 430 px cards in its row/);
  });

  it("wraps an unbroken word, CJK prose and a long title the way the browser does", async () => {
    const japanese =
      "海外店舗の売上と注文数が増え、配送にかかる時間は短くなりました。各地域の傾向を比較して、来月の販売計画を見直します。";
    for (const markdown of ["W".repeat(500), japanese.repeat(8)]) {
      expect(
        await fits([line(8, "compact"), text(markdown, { title: "Notes" })]),
        markdown.slice(0, 10),
      ).toHaveLength(1);
    }
    const cjk = "売上は前月から大きく伸びました。".repeat(36);
    expect(await fits([line(8), text(cjk, { title: "Notes" })])).toHaveLength(1);
    const title =
      "What moved in October across every region, channel and merchant tier, and why the West led the growth while the Midwest held steady";
    expect(await fits([line(8), text(bullets(5), { title })])).toHaveLength(1);
  });

  it("warns beside line, area and vertical bar charts, and stays silent beside cards whose height it does not measure", async () => {
    for (const chart of [
      line(8),
      { type: "bar", metrics: ["revenue"], grain: "month", span: 8 },
      { type: "area", metrics: ["revenue"], grain: "month", span: 8 },
      { type: "bar", metrics: ["revenue", "orders"], by: "region", span: 8 },
      { ...line(8), title: Array(12).fill("{{revenue}}").join(" ") },
    ]) {
      expect(await fits([chart, text(bullets(8), { title: "Notes" })]), chart.type).toHaveLength(1);
    }
    for (const other of [
      { type: "bar", metrics: ["revenue"], by: "region", orientation: "horizontal", span: 8 },
      { type: "line", metrics: ["revenue"], grain: "month", split: "region", span: 8 },
      { type: "pie", metric: "revenue", by: "region", span: 8 },
      { type: "kpi", metric: "revenue", span: 8 },
      { ...line(8), facet: "region" },
      { ...line(8), title: LAT.repeat(3) },
    ]) {
      expect(await fits([other, text(bullets(8), { title: "Notes" })]), other.type).toEqual([]);
    }
  });

  it("never compares a chart and a text card across a report page break", async () => {
    const fence = (yaml: string) => `\`\`\`hatchmark\n${yaml}\n\`\`\`\n`;
    const notes = bullets(11)
      .split("\n")
      .map((s) => `  ${s}`)
      .join("\n");
    const report = [
      "---",
      "title: Sales",
      "period:",
      "  asOf: latest_data",
      "  range: last_12_months",
      "  compare: previous_period",
      "---",
      "",
      fence("type: line\nmetrics: [revenue]\ngrain: month\nspan: 6"),
      "---",
      "",
      fence(`type: text\nspan: 6\ntitle: Notes\nmarkdown: |\n${notes}`),
    ].join("\n");
    const written = await project({ "reports/sales.md": report });
    const built = await buildProject(written.root);
    expect(built.code, JSON.stringify(built.report)).toBe(0);
    const html = await readFile(path.join(written.root, "dist", "sales", "index.html"), "utf8");
    expect(html.match(/<section class="hm-grid(?: hm-break)?">/g)).toEqual([
      '<section class="hm-grid">',
      '<section class="hm-grid hm-break">',
    ]);
    const { diagnostics = [] } = built.report as { diagnostics?: Diagnostic[] };
    expect(diagnostics.filter((d) => d.code === "HM5051")).toEqual([]);
  });

  it("draws each chart once however many text cards sit beside it, and not for other period presets or a custom range", async () => {
    const written = await project({
      "dashboards/sales.yaml": {
        title: "Sales",
        period: PERIOD,
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_30_days", "last_7_days"],
            default: "last_30_days",
            custom: true,
          },
        ],
        blocks: [line(4), text("Short."), text("Also short.")],
      },
    });
    const built = await run(written.root, written.project, "sales");
    const data = built.data as NonNullable<typeof built.data>;
    const draw = vi.spyOn(page, "renderChartSvg");
    try {
      expect(textFits(data, new Set())).toEqual([]);
      expect(draw).toHaveBeenCalledTimes(1);
      draw.mockClear();
      const { code } = await buildProject(written.root);
      expect(code).toBe(0);
      expect(draw).toHaveBeenCalledTimes(1);
      const html = await readFile(path.join(written.root, "dist", "sales", "index.html"), "utf8");
      const periods = JSON.parse(
        /<script type="application\/json" data-hm-periods>(.*?)<\/script>/s.exec(html)?.[1] ?? "{}",
      ) as PeriodData;
      const custom = periods.custom as NonNullable<PeriodData["custom"]>;
      draw.mockClear();
      customRangeDashboard(custom, periods.filter, custom.span);
      expect(draw).not.toHaveBeenCalled();
    } finally {
      draw.mockRestore();
    }
  });

  it("draws charts only for the view that reports HM5051, not for segment views", async () => {
    const written = await project({
      "segments/west.yaml": {
        label: "West",
        filters: [{ column: "region", op: "eq", value: "West" }],
      },
      "dashboards/sales.yaml": {
        title: "Sales",
        period: PERIOD,
        filters: [{ type: "segment", id: "segments", segments: ["west"] }],
        blocks: [line(8), text(bullets(8), { title: "Notes" })],
      },
    });
    const draw = vi.spyOn(page, "renderChartSvg");
    try {
      const built = await buildProject(written.root);
      expect(built.code, JSON.stringify(built.report)).toBe(0);
      expect(draw).toHaveBeenCalledTimes(1);
      const { diagnostics = [] } = built.report as { diagnostics?: Diagnostic[] };
      expect(diagnostics.filter((d) => d.code === "HM5051")).toHaveLength(1);
    } finally {
      draw.mockRestore();
    }
  });

  it("measures text cards at the 1160 tier beside the sidebar", async () => {
    const markdown = Array.from({ length: 140 }, (_, i) => `word${i % 7}`).join(" ");
    const blocks = [line(8), { type: "text", markdown, span: 4, title: "Notes" }];
    expect(await fits(blocks)).toEqual([]);
    const found = await fits(blocks, true);
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toMatch(
      /^this text card is about \d+ px tall at 1440 px beside the navigation, taller than the 366 px cards in its row/,
    );
  });
});
