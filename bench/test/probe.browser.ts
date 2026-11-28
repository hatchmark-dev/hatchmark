/// <reference lib="dom" />
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installProbe, type ProbeInput, type Visual } from "../src/probe.ts";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

const LINE = `<svg width="300" height="100"><path fill="none" stroke="#06c" stroke-width="2" d="M0,90${Array.from({ length: 11 }, (_, i) => `L${(i + 1) * 25},${80 - i * 6}`).join("")}"/></svg>`;
const BARS = `<svg width="300" height="120">${Array.from({ length: 6 }, (_, i) => `<rect x="0" y="${i * 20}" width="${250 - i * 30}" height="12" fill="#06c"/>`).join("")}</svg>`;
const ROWS = (first: string) =>
  `<table><tbody><tr><td>${first}</td><td>10</td></tr>${"<tr><td>Other</td><td>5</td></tr>".repeat(5)}</tbody></table>`;

async function open(html: string, input: ProbeInput): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 412, height: 900 } });
  await page.addInitScript(installProbe, input);
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
  return page;
}

const ready = (page: Page) =>
  page.evaluate(() => window.__bench.result().visuals.map((v) => v.readyAt !== null));
const input = (visuals: Visual[], load = {}, filtered = {}): ProbeInput => ({
  visuals,
  load,
  filtered,
});

describe("probe readiness", () => {
  it("does not count an SVG with only <defs> paths or a canvas filled with one colour as a chart", async () => {
    const page = await open(
      `<figure id="svg" style="position:absolute;left:500px"><svg width="100" height="100"><defs><path d="M0 0L20 20L30 30L40 40L50 50L60 60L70 70L80 80L90 90"/></defs></svg></figure>
       <div id="canvas"><canvas width="300" height="150"></canvas></div>
       <script>const c = document.querySelector("canvas"); c.getContext("2d").fillRect(0, 0, c.width, c.height);</script>`,
      input([
        { name: "svg", kind: "line", selector: "#svg svg" },
        { name: "canvas", kind: "canvas", selector: "#canvas canvas" },
      ]),
    );
    await page.waitForTimeout(300);
    expect(await ready(page)).toEqual([false, false]);
    await page.close();
  });

  it("counts drawn lines, bars, canvas ink, matching numbers and table rows", async () => {
    const page = await open(
      `<div id="line">${LINE}</div><div id="bars">${BARS}</div><canvas id="c" width="300" height="150"></canvas>
       <p id="kpi">$24.7M</p><p id="wrong">$30.0M</p><div id="table">${ROWS("United States")}</div>
       <script>
         const g = document.getElementById("c").getContext("2d");
         g.fillStyle = "#fff"; g.fillRect(0, 0, 300, 150);
         g.fillStyle = "#06c"; for (let i = 0; i < 6; i++) g.fillRect(10, 10 + i * 22, 260 - i * 30, 14);
       </script>`,
      input(
        [
          { name: "line", kind: "line", selector: "#line svg" },
          { name: "bars", kind: "bars", selector: "#bars svg" },
          { name: "canvas", kind: "canvas", selector: "#c" },
          { name: "kpi", kind: "number", selector: "#kpi" },
          { name: "wrong", kind: "number", selector: "#wrong" },
          { name: "table", kind: "table", selector: "#table table" },
        ],
        {
          kpi: { number: 24_719_033.37 },
          wrong: { number: 24_719_033.37 },
          table: { firstRow: "United States" },
        },
      ),
    );
    await page.waitForTimeout(300);
    expect(await ready(page)).toEqual([true, true, true, true, false, true]);
    await page.close();
  });

  it("forgets readiness when a visual disappears", async () => {
    const page = await open(
      `<div id="line">${LINE}</div>`,
      input([{ name: "line", kind: "line", selector: "#line svg" }]),
    );
    await page.waitForFunction(() => window.__bench.allReady());
    await page.evaluate(() => document.querySelector("#line svg")?.remove());
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.__bench.allReady())).toBe(false);
    await page.close();
  });
});

describe("probe filter settlement", () => {
  const visuals: Visual[] = [
    { name: "kpi", kind: "number", selector: "#kpi" },
    { name: "line", kind: "line", selector: "#line svg" },
  ];
  const html = `<button id="noop">Apply</button><button id="apply">Apply</button><p id="kpi">266,407</p><div id="line">${LINE}</div>
    <script>
      document.getElementById("apply").addEventListener("click", () => setTimeout(() => {
        document.getElementById("kpi").textContent = "78,682";
        document.querySelector("#line path").setAttribute("stroke-width", "3");
      }, 50));
    </script>`;
  const expectations = input(visuals, { kpi: { number: 266_407 } }, { kpi: { number: 78_682 } });

  it("never settles when nothing but inert attributes change and the click does nothing", async () => {
    const page = await open(html, expectations);
    await page.waitForFunction(() => window.__bench.allReady());
    await page.evaluate(() => {
      window.__bench.arm();
      for (const p of document.querySelectorAll("p, path")) p.setAttribute("data-noise", "1");
    });
    await page.click("#noop");
    await page.waitForTimeout(800);
    const result = await page.evaluate(() => window.__bench.result().interaction);
    expect(result.startedAt).not.toBeNull();
    expect(result.settledAt).toBeNull();
    expect(await page.evaluate(() => window.__bench.settled(500))).toBe(false);
    await page.close();
  });

  it("settles after the filtered values are shown, never before the commit", async () => {
    const page = await open(html, expectations);
    await page.waitForFunction(() => window.__bench.allReady());
    await page.evaluate(() => window.__bench.arm());
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => window.__bench.settled(500))).toBe(false);
    await page.click("#apply");
    await page.waitForFunction(() => window.__bench.settled(300), undefined, { timeout: 5000 });
    const { startedAt, settledAt } = await page.evaluate(() => window.__bench.result().interaction);
    expect(startedAt).not.toBeNull();
    expect(settledAt).not.toBeNull();
    expect((settledAt ?? 0) - (startedAt ?? 0)).toBeGreaterThanOrEqual(40);
    await page.close();
  });
});
