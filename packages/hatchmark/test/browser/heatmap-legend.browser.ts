import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "../node/fixture.js";

let browser: Browser;
let file: string;

beforeAll(async () => {
  const lines = ["sold_at,region,channel,amount,units,big"];
  const regions = ["North", "South", "East", "West", "Central", "Pacific", "Mountain"];
  const channels = ["Email", "Paid", "Social", "Direct", "Referral", "Partner", "Events"];
  let i = 0;
  for (const r of regions) {
    for (const c of channels) {
      i++;
      lines.push(
        `2026-01-0${1 + (i % 9)}T10:00:00Z,${r},${c},${10000 + i * 1450},${2500 + i * 330},${(i % 8) * 100000}`,
      );
    }
  }
  const sum = (label: string, column: string, format: unknown) =>
    metric(
      { label, type: "aggregate", table: "sales", time: "sold_at", aggregate: "sum", column },
      format,
    );
  const heat = (id: string, value: string) => ({
    type: "heatmap",
    id,
    y: "region",
    x: "channel",
    value,
  });
  const p = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Legend",
      sources: { sales: { type: "csv", path: "data/sales.csv" } },
    },
    "data/sales.csv": `${lines.join("\n")}\n`,
    "metrics/revenue.yaml": sum("Revenue", "amount", { type: "currency" }),
    "metrics/spend.yaml": sum("Spend", "units", { type: "currency" }),
    "metrics/units.yaml": sum("Units", "units", { type: "number" }),
    "metrics/big.yaml": sum("Bookings", "big", { type: "currency" }),
    "dashboards/legend.yaml": {
      title: "Legend",
      period: { asOf: "2026-02-01", range: "all_time", compare: "none" },
      blocks: [
        heat("money", "revenue"),
        heat("spend", "spend"),
        heat("count", "units"),
        heat("big", "big"),
      ],
    },
  });
  const built = await buildProject(p.root);
  if (built.code !== 0) throw new Error(JSON.stringify(built.report).slice(0, 1500));
  file = `file://${path.join(p.root, "dist", "legend", "index.html")}`;
  browser = await chromium.launch();
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

for (const width of [320, 360, 390, 1440]) {
  it(`keeps every shown scale label apart and the scale inside its card at ${width} px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(file);
    const grids = await page.evaluate(() =>
      [...document.querySelectorAll("[data-hm-heatmap]")].map((g) => {
        const labels = [...g.querySelectorAll<HTMLElement>(".hm-hx-lb i")]
          .filter((e) => e.getClientRects().length > 0)
          .map((e) => {
            const r = e.getBoundingClientRect();
            return { t: e.textContent, l: r.left, r: r.right };
          });
        return {
          boxes: [...g.querySelectorAll(".hm-hx-lb")].map((e) => e.getBoundingClientRect().width),
          overlaps: labels
            .slice(1)
            .filter((x, k) => x.l < (labels[k]?.r ?? 0) + 2)
            .map((x) => x.t),
          shown: labels.length,
          scaleRight: g.querySelector(".hm-hx-scale")?.getBoundingClientRect().right ?? 0,
          cardRight: g.getBoundingClientRect().right,
        };
      }),
    );
    expect(grids).toHaveLength(4);
    for (const g of grids) {
      expect(g.overlaps).toEqual([]);
      expect(g.shown).toBeGreaterThanOrEqual(2);
      expect(g.scaleRight).toBeLessThanOrEqual(g.cardRight + 0.5);
      if (width === 1440) for (const box of g.boxes) expect(box).toBeCloseTo(40, 0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await page.close();
  });
}
