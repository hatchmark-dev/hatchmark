/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { formatValue } from "@hatchmark/render/index.js";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { combinedState, type SegmentData, stateKey } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "../node/fixture.js";

const VALUES = [
  "Email",
  "Car\rriage",
  "Win\r\nLine",
  "Café",
  "Cafe\u0301",
  "a&b=c",
  "100% #1",
  " pad ",
  "Nu\u0000l",
];

let browser: Browser;
let root: string;

beforeAll(async () => {
  const rows = ["ordered_at,channel,amount"];
  for (let i = 0; i < 160; i++) {
    const at = new Date(Date.parse("2026-01-01T00:00:00Z") + i * 3_600_000 * 9).toISOString();
    const value = String(VALUES[i % VALUES.length]).replaceAll('"', '""');
    rows.push([at, `"${value}"`, String(((i * 37) % 500) + (i % VALUES.length))].join(","));
  }
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const kpis = [
    { type: "kpi", id: "revenue", metric: "revenue" },
    { type: "kpi", id: "orders", metric: "orders" },
  ];
  const period = { asOf: "2026-06-30", range: "all_time", compare: "none" };
  const select = { type: "select", id: "channel", column: "channel" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "attack",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": `${rows.join("\n")}\n`,
    "metrics/revenue.yaml": metric({ ...base, aggregate: "sum", column: "amount" }),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "dashboards/single.yaml": { title: "S", period, filters: [select], blocks: kpis },
    "dashboards/multi.yaml": {
      title: "M",
      period,
      filters: [{ ...select, multiple: true }],
      blocks: kpis,
    },
  });
  root = project.root;
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report).slice(0, 1500)).toBe(0);
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

const file = (name: string) => `file://${path.join(root, "dist", name, "index.html")}`;
async function embedded(name: string): Promise<SegmentData> {
  const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
  return readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "{}",
    ),
  );
}
const shown = (data: DashboardData | undefined, m: string) => {
  const block = data?.blocks.find((b): b is KpiData => b.type === "kpi" && b.metric === m);
  const info = data?.metrics[m];
  if (!data || !block || !info) throw new Error(`no KPI ${m}`);
  return formatValue(block.value, info, data.locale, "headline");
};
const optionAt = "[data-hm-select] [role=option]:not([data-hm-all])";

describe("select filter runtime attacks", () => {
  it("shows each value's own numbers when clicked and after a share-link reload, CR and NUL included", async () => {
    const data = await embedded("single");
    const keys = data.selects?.[0]?.options.map((o) => o.key) ?? [];
    expect(keys).toContain("Car\rriage");
    expect(keys).toContain("Nu\u0000l");
    const problems: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i] as string;
      const want = shown(data.states[stateKey([[key]], "")]?.data, "revenue");
      const page = await browser.newPage();
      await page.goto(file("single"));
      await page.locator(".hm-select-button").click();
      await page.locator(optionAt).nth(i).click();
      await page.waitForTimeout(300);
      const clicked = await page.locator(".hm-kpi-value").first().textContent();
      const link = page.url();
      const again = await browser.newPage();
      await again.goto(link);
      await again.waitForTimeout(300);
      const reloaded = await again.locator(".hm-kpi-value").first().textContent();
      if (clicked !== want || reloaded !== want)
        problems.push(JSON.stringify({ key, want, clicked, reloaded, link }));
      await page.close();
      await again.close();
    }
    expect(problems).toEqual([]);
  });

  it("shows each set's numbers as a multiple select grows from one value", async () => {
    const data = await embedded("multi");
    const keys = data.selects?.[0]?.options.map((o) => o.key) ?? [];
    const page = await browser.newPage();
    await page.goto(file("multi"));
    await page.locator(".hm-select-button").click();
    const problems: string[] = [];
    for (let i = 0; i < keys.length - 1; i++) {
      await page.locator(optionAt).nth(i).click();
      await page.waitForTimeout(200);
      const chosen = keys.slice(0, i + 1);
      const built = data.states[stateKey([chosen], "")]?.data;
      const want = shown(
        built ??
          combinedState(
            data.combine as NonNullable<SegmentData["combine"]>,
            stateKey([[]], ""),
            { channel: chosen },
            { channel: chosen },
          )?.data,
        "revenue",
      );
      const got = await page.locator(".hm-kpi-value").first().textContent();
      if (got !== want) problems.push(JSON.stringify({ chosen, want, got }));
    }
    expect(problems).toEqual([]);
  });
});
