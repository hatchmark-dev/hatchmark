/// <reference lib="dom" />
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Expectation, installProbe, type ProbeInput, type Visual } from "../src/probe.ts";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

const ALL_SERIES = [10, 14, 12, 18, 16, 20, 19, 24, 22, 26, 30, 28];
const EMEA_SERIES = [30, 22, 26, 12, 18, 10, 16, 8, 14, 20, 6, 9];
const ALL_BARS = [100, 80, 60, 40, 30, 10];
const EMEA_BARS = [100, 95, 50, 45, 20, 15];

const MONTH_STARTS = Array.from({ length: 12 }, (_, m) => Date.UTC(2025, 10 + m, 1));
const byDate = (m: number) =>
  10 +
  (275 * ((MONTH_STARTS[m] as number) - (MONTH_STARTS[0] as number))) /
    ((MONTH_STARTS[11] as number) - (MONTH_STARTS[0] as number));
const lineSvg = (values: number[], x = (m: number) => 10 + m * 25) => {
  const max = Math.max(...ALL_SERIES, ...EMEA_SERIES);
  const d = values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i)},${95 - (v / max) * 80}`).join("");
  return `<svg width="300" height="100"><path d="M0,95L300,95" stroke="#ccc" fill="none"/><path fill="none" stroke="#06c" stroke-width="2" d="${d}"/></svg>`;
};
const barsSvg = (values: number[]) =>
  `<svg width="300" height="130">${values
    .map(
      (v, i) =>
        `<rect x="0" y="${i * 20}" width="${(v / (values[0] ?? 1)) * 250}" height="12" fill="#06c"/>`,
    )
    .join("")}</svg>`;
const rows = (label: string, revenue: string, orders: string) =>
  `<table><tbody><tr><th>${label}</th><td>${revenue}</td><td>${orders}</td></tr>${"<tr><td>Other</td><td>5</td><td>1</td></tr>".repeat(5)}</tbody></table>`;
const canvasScript = (id: string, bars: number[] | null) => `<script>{
  const g = document.getElementById("${id}").getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, 300, 160);
  g.fillStyle = "#ccc"; for (let i = 0; i < 6; i++) g.fillRect(10, 10 + i * 28, 280, 1);
  ${bars === null ? "" : `g.fillStyle = "#06c"; ${JSON.stringify(bars)}.forEach((v, i) => g.fillRect(10, 14 + i * 24, (v / ${bars[0]}) * 260, 14));`}
}</script>`;

async function open(html: string, input: ProbeInput): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 412, height: 1600 } });
  await page.addInitScript(installProbe, input);
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
  return page;
}

const timings = (page: Page) =>
  page.evaluate(() =>
    window.__bench.result().visuals.map((v) => [v.readyAt !== null, v.visibleAt !== null]),
  );
const input = (
  visuals: Visual[],
  load: Record<string, Expectation> = {},
  filtered: Record<string, Expectation> = {},
): ProbeInput => ({
  visuals,
  load,
  filtered,
  monthStarts: MONTH_STARTS,
});

describe("probe readiness", () => {
  it("counts a chart as ready only when its data marks match the oracle, and as visible only in the viewport", async () => {
    const page = await open(
      `<div id="line">${lineSvg(ALL_SERIES)}</div>
       <div id="offscreen" style="position:absolute;left:600px;top:0">${lineSvg(ALL_SERIES)}</div>
       <div id="wrongline">${lineSvg(EMEA_SERIES)}</div>
       <div id="hiddenline">${lineSvg(ALL_SERIES).replace('stroke="#06c"', 'stroke="#06c" visibility="hidden"')}</div>
       <div id="bars">${barsSvg(ALL_BARS)}</div>
       <div id="wrongbars">${barsSvg(EMEA_BARS)}</div>
       <canvas id="grid" width="300" height="160"></canvas>${canvasScript("grid", null)}
       <canvas id="ink" width="300" height="160"></canvas>${canvasScript("ink", ALL_BARS)}
       <p id="kpi">$24.7M</p><p id="wrongkpi">$30.0M</p>
       <div id="table">${rows("United States", "$10.6M", "114,540")}</div>
       <div id="staletable">${rows("United States", "$2.26M", "24,433")}</div>
       <div id="swappedtable">${rows("United States", "114,540", "$10.6M")}</div>`,
      input(
        [
          { name: "line", kind: "line", selector: "#line svg" },
          { name: "offscreen", kind: "line", selector: "#offscreen svg" },
          { name: "wrongline", kind: "line", selector: "#wrongline svg" },
          { name: "hiddenline", kind: "line", selector: "#hiddenline svg" },
          { name: "bars", kind: "bars", selector: "#bars svg" },
          { name: "wrongbars", kind: "bars", selector: "#wrongbars svg" },
          { name: "grid", kind: "bars", canvas: true, selector: "#grid" },
          { name: "ink", kind: "bars", canvas: true, selector: "#ink" },
          { name: "kpi", kind: "number", selector: "#kpi" },
          { name: "wrongkpi", kind: "number", selector: "#wrongkpi" },
          { name: "table", kind: "table", selector: "#table table" },
          { name: "staletable", kind: "table", selector: "#staletable table" },
          { name: "swappedtable", kind: "table", selector: "#swappedtable table" },
        ],
        {
          line: { series: [ALL_SERIES] },
          offscreen: { series: [ALL_SERIES] },
          wrongline: { series: [ALL_SERIES] },
          hiddenline: { series: [ALL_SERIES] },
          bars: { bars: ALL_BARS },
          wrongbars: { bars: ALL_BARS },
          grid: { bars: ALL_BARS },
          ink: { bars: ALL_BARS },
          kpi: { number: 24_719_033.37 },
          wrongkpi: { number: 24_719_033.37 },
          table: { firstRow: { label: "United States", numbers: [10_634_845.81, 114_540] } },
          staletable: { firstRow: { label: "United States", numbers: [10_634_845.81, 114_540] } },
          swappedtable: {
            firstRow: { label: "United States", numbers: [10_634_845.81, 114_540] },
          },
        },
      ),
    );
    await page.waitForTimeout(400);
    expect(await timings(page)).toEqual([
      [true, true],
      [true, false],
      [false, false],
      [false, false],
      [true, true],
      [false, false],
      [false, false],
      [true, true],
      [true, true],
      [false, false],
      [true, true],
      [false, false],
      [false, false],
    ]);
    await page.close();
  });

  it("forgets readiness when a visual disappears", async () => {
    const page = await open(
      `<div id="line">${lineSvg(ALL_SERIES)}</div>`,
      input([{ name: "line", kind: "line", selector: "#line svg" }], {
        line: { series: [ALL_SERIES] },
      }),
    );
    await page.waitForFunction(() => window.__bench.allReady());
    await page.evaluate(() => document.querySelector("#line svg")?.remove());
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.__bench.allReady())).toBe(false);
    await page.close();
  });
});

describe("probe line readings", () => {
  it("accepts months spaced evenly or by date, and rejects wrong months whose midpoints are right", async () => {
    const alternating = ALL_SERIES.map((v, m) => v + (m % 2 === 0 ? 4 : -4));
    const page = await open(
      `<div id="even">${lineSvg(ALL_SERIES)}</div>
       <div id="dated">${lineSvg(ALL_SERIES, byDate)}</div>
       <div id="alternating">${lineSvg(alternating)}</div>`,
      input(
        [
          { name: "even", kind: "line", selector: "#even svg" },
          { name: "dated", kind: "line", selector: "#dated svg" },
          { name: "alternating", kind: "line", selector: "#alternating svg" },
        ],
        {
          even: { series: [ALL_SERIES] },
          dated: { series: [ALL_SERIES] },
          alternating: { series: [ALL_SERIES] },
        },
      ),
    );
    await page.waitForTimeout(400);
    expect(await timings(page)).toEqual([
      [true, true],
      [true, true],
      [false, false],
    ]);
    await page.close();
  });
});

describe("probe filter settlement", () => {
  it("settles only when every visual shows the filtered values, not when labels or attributes change", async () => {
    const visuals: Visual[] = [
      { name: "kpi", kind: "number", selector: "#kpi" },
      { name: "line", kind: "line", selector: "#line svg" },
      { name: "bars", kind: "bars", selector: "#bars svg" },
      { name: "table", kind: "table", selector: "#table table" },
    ];
    const page = await open(
      `<button id="partial">Apply</button><button id="full">Apply</button><p id="kpi">266,407</p>
       <div id="line">${lineSvg(ALL_SERIES)}</div><div id="bars">${barsSvg(ALL_BARS)}</div>
       <div id="table">${rows("United States", "$10.6M", "114,540")}</div>
       <script>
         document.getElementById("partial").addEventListener("click", () => {
           document.getElementById("kpi").textContent = "78,682";
           document.querySelector("#table th").textContent = "United Kingdom";
           for (const svg of document.querySelectorAll("svg")) svg.setAttribute("data-region", "EMEA");
         });
         document.getElementById("full").addEventListener("click", () => setTimeout(() => {
           document.getElementById("line").innerHTML = ${JSON.stringify(lineSvg(EMEA_SERIES))};
           document.getElementById("bars").innerHTML = ${JSON.stringify(barsSvg(EMEA_BARS))};
           document.getElementById("table").innerHTML = ${JSON.stringify(rows("United Kingdom", "$2.26M", "24,433"))};
         }, 50));
       </script>`,
      input(
        visuals,
        {
          kpi: { number: 266_407 },
          line: { series: [ALL_SERIES] },
          bars: { bars: ALL_BARS },
          table: { firstRow: { label: "United States", numbers: [10_634_845.81, 114_540] } },
        },
        {
          kpi: { number: 78_682 },
          line: { series: [EMEA_SERIES] },
          bars: { bars: EMEA_BARS },
          table: { firstRow: { label: "United Kingdom", numbers: [2_256_714.35, 24_433] } },
        },
      ),
    );
    await page.waitForFunction(() => window.__bench.allReady());
    await page.evaluate(() => window.__bench.arm());
    await page.click("#partial");
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => window.__bench.settled(500))).toBe(false);
    expect(await page.evaluate(() => window.__bench.result().interaction.settledAt)).toBeNull();

    await page.click("#full");
    await page.waitForFunction(() => window.__bench.settled(300), undefined, { timeout: 5000 });
    const { startedAt, settledAt } = await page.evaluate(() => window.__bench.result().interaction);
    expect(startedAt).not.toBeNull();
    expect((settledAt ?? 0) - (startedAt ?? 0)).toBeGreaterThan(0);
    await page.close();
  });
});
