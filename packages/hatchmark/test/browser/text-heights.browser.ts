/// <reference lib="dom" />
import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import {
  stripHeight,
  TEXT_TOLERANCE,
  tableCardHeight,
  textFitHeight,
} from "../../src/spec/text-fit.js";
import { buildProject, metric, removeProjects, writeProject } from "../node/fixture.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

function orders(): string {
  const lines = ["order_id,ordered_at,status,amount"];
  let id = 0;
  for (const m of ["05", "06"])
    for (let d = 1; d <= 28; d++)
      for (let k = 0; k < 3; k++)
        lines.push(
          `${id++},2026-${m}-${String(d).padStart(2, "0")}T1${k}:00:00Z,${id % 4 === 0 ? "refunded" : "paid"},${(50 + ((id * 37) % 200)).toFixed(2)}`,
        );
  return `${lines.join("\n")}\n`;
}

const usd = { type: "currency", currency: "USD" };
const base = { type: "aggregate", table: "orders", time: "ordered_at" };
const PERIOD = {
  asOf: "2026-07-01",
  range: { last_complete: "month" },
  compare: "previous_period",
};
const line = (span = 8) => ({ type: "line", metrics: ["revenue"], grain: "day", span });
const LATIN =
  "revenue moved as the spring catalog reached more stores in the West and the Midwest, while orders held steady.";
const bullets = (n: number, s = LATIN) =>
  Array.from({ length: n }, (_, i) => `- Point ${i + 1}: ${s}`).join("\n");
const note = (markdown: string, extra: Record<string, unknown> = {}) => ({
  type: "text",
  span: 4,
  markdown,
  ...extra,
});

const TEXTS: Record<string, unknown[]> = {
  bullets: [line(8), note(bullets(5), { title: "Notes" })],
  bold: [line(8), note(bullets(5, `**${LATIN}**`), { title: "Notes" })],
  title: [
    line(8),
    note(bullets(5), {
      title:
        "What moved in October across every region, channel and merchant tier, and why the West led the growth while the Midwest held steady",
    }),
  ],
  urls: [
    line(8),
    note(
      Array.from(
        { length: 6 },
        (_, i) =>
          `- https://data.example.com/exports/2026/orders_by_region_q${i}.csv shows revenue moved in the West.`,
      ).join("\n"),
      { title: "Sources" },
    ),
  ],
  wide: [line(6), note(bullets(7, `${LATIN} Margins also held.`), { span: 6, title: "Notes" })],
  kpis: [
    { type: "kpi", metric: "revenue" },
    { type: "kpi", metric: "orders" },
    note(bullets(5), { span: 6 }),
  ],
  table: [
    { type: "table", metrics: ["revenue"], by: ["status"], span: 8 },
    note("Paid orders lead."),
  ],
  long_table: [
    { type: "table", metrics: ["revenue"], by: ["order_id"], span: 8 },
    note("Every order."),
  ],
};

interface Measured {
  texts: { natural: number }[];
  strip?: number;
  table?: number;
}

describe("text card heights against Chromium at 1280 px", () => {
  it("estimates the natural height of text cards, KPI strips and tables within the tolerance", async () => {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Heights",
        sources: { orders: { type: "csv", path: "orders.csv" } },
      },
      "orders.csv": orders(),
      "metrics/revenue.yaml": metric(
        { ...base, label: "Revenue", aggregate: "sum", column: "amount" },
        usd,
      ),
      "metrics/orders.yaml": metric({ ...base, label: "Orders", aggregate: "count" }),
      ...Object.fromEntries(
        Object.entries(TEXTS).map(([n, blocks]) => [
          `dashboards/${n}.yaml`,
          { title: n, period: PERIOD, blocks },
        ]),
      ),
    });
    expect((await buildProject(root)).code).toBe(0);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    for (const [name, blocks] of Object.entries(TEXTS)) {
      await page.goto(`file://${path.join(root, "dist", name, "index.html")}`);
      await page.evaluate(() => document.fonts.ready);
      const measured: Measured = await page.evaluate(() => {
        const natural = (el: HTMLElement) => {
          el.style.alignSelf = "start";
          const h = el.getBoundingClientRect().height;
          el.style.alignSelf = "";
          return h;
        };
        const texts = [...document.querySelectorAll<HTMLElement>(".hm-text")].map((t) => ({
          natural: natural(t),
        }));
        const strip = document.querySelector<HTMLElement>(".hm-strip");
        const table = document.querySelector<HTMLElement>(".hm-card.hm-table");
        return {
          texts,
          ...(strip ? { strip: natural(strip) } : {}),
          ...(table ? { table: natural(table) } : {}),
        };
      });
      const text = blocks.find((b) => (b as { type: string }).type === "text") as {
        markdown: string;
        span: number;
        title?: string;
      };
      const estimate = textFitHeight(text.markdown, "note", text.span, text.title);
      expect(Math.abs(estimate - (measured.texts[0]?.natural ?? 0)), name).toBeLessThanOrEqual(
        TEXT_TOLERANCE,
      );
      if (measured.strip !== undefined) {
        expect(Math.abs(stripHeight(false, "default") - measured.strip), name).toBeLessThanOrEqual(
          TEXT_TOLERANCE,
        );
      }
      if (measured.table !== undefined) {
        const rows = name === "table" ? 2 : 168;
        expect(
          Math.abs(tableCardHeight(rows, true, "default", true) - measured.table),
          name,
        ).toBeLessThanOrEqual(TEXT_TOLERANCE);
      }
    }
    await page.close();
  });
});
