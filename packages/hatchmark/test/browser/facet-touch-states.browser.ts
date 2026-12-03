import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderDashboardPage } from "@hatchmark/render/index.js";
import { chromium, webkit } from "playwright";
import { expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

it("a tap in any facet panel shows that panel's tooltip only", { timeout: 600_000 }, async () => {
  const variants = GALLERY.filter((v) => v.variant.startsWith("facet"));
  const dir = await mkdtemp(path.join(tmpdir(), "hat283-touch-"));
  const problems: string[] = [];
  const log: string[] = [];
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      await cp(
        new URL("../../assets/runtime/hatchmark.js", import.meta.url),
        path.join(dir, "hatchmark.js"),
      );
      for (const v of variants) {
        const file = path.join(dir, `${v.variant}.html`);
        const html = renderDashboardPage(v.data, {
          assets: { runtime: "hatchmark.js", fonts: {} },
        });
        await writeFile(file, html);
        for (const vp of [
          { width: 1440, height: 900 },
          { width: 390, height: 844 },
        ]) {
          const page = await browser.newPage({
            hasTouch: true,
            isMobile: vp.width < 500,
            viewport: vp,
          });
          await page.goto(`file://${file}`);
          const figs = page.locator(".hm-facets figure");
          const n = await figs.count();
          const tap = async (i: number, at: number) => {
            const svg = figs.nth(i).locator("svg[data-hm-kind]:visible");
            await svg.scrollIntoViewIfNeeded();
            const p = await svg.evaluate((node, at) => {
              const s = node as SVGSVGElement;
              const [l = 0, t = 0, r = 0, b = 0] = (s.getAttribute("data-hm-plot") ?? "")
                .split(",")
                .map(Number);
              const box = s.getBoundingClientRect();
              const k = box.width / s.viewBox.baseVal.width;
              const [x0 = 0, x1 = 0, m = 0] = (s.getAttribute("data-hm-x") ?? "")
                .split(",")
                .map(Number);
              const raw = l + (r - l) * at;
              const snapped =
                m > 1
                  ? x0 + ((x1 - x0) * Math.round(((raw - x0) / (x1 - x0)) * (m - 1))) / (m - 1)
                  : raw;
              return { x: snapped * k, y: ((t + b) / 2) * k };
            }, at);
            await svg.tap({ position: p });
            await page.waitForTimeout(30);
          };
          const visible = async () => {
            const out: number[] = [];
            for (let i = 0; i < n; i++)
              out.push(await figs.nth(i).locator(".hm-tip:visible").count());
            return out;
          };
          const seq: [number, number][] = [];
          for (let i = 0; i < n; i++) seq.push([i, 0.5]);
          seq.push([0, 0.5], [n - 1, 0.5], [n - 1, 0.2], [0, 0.2], [Math.floor(n / 2), 0.8]);
          const readout = (await page.locator("svg[data-hm-readout]").count()) > 0;
          for (const [i, at] of seq) {
            await tap(i, at);
            if (readout) {
              const tips = (await visible()).reduce((a, b) => a + b, 0);
              if (tips !== 0)
                problems.push(
                  `${engine.name()} ${v.variant} ${vp.width} readout chart shows a floating tip`,
                );
              for (let j = 0; j < n; j++) {
                const svg = figs.nth(j).locator("svg[data-hm-kind]:visible");
                const [x0 = 0, x1 = 0, m = 1] = ((await svg.getAttribute("data-hm-x")) ?? "")
                  .split(",")
                  .map(Number);
                const [l = 0, , r = 0] = ((await svg.getAttribute("data-hm-plot")) ?? "")
                  .split(",")
                  .map(Number);
                const xv = l + (r - l) * at;
                const idx = Math.max(
                  0,
                  Math.min(m - 1, Math.round(((xv - x0) / (x1 - x0)) * (m - 1))),
                );
                const rt = JSON.parse(
                  (await figs.nth(j).locator(":scope > script").textContent()) ?? "{}",
                );
                const want = rt.series[0].short[idx];
                const rv = (await svg.locator(".hm-rv-0").textContent()) ?? "";
                if (rt.series[0].v[idx] !== null && rv !== want)
                  problems.push(
                    `${engine.name()} ${v.variant} ${vp.width} tap ${i}@${at} panel ${j} readout ${JSON.stringify(rv)} want ${JSON.stringify(want)} idx ${idx}`,
                  );
              }
              continue;
            }
            const got = await visible();
            const want = got.map((_, j) => (j === i ? 1 : 0));
            if (JSON.stringify(got) !== JSON.stringify(want))
              problems.push(
                `${engine.name()} ${v.variant} ${vp.width} tap ${i}@${at}: ${JSON.stringify(got)}`,
              );
            else {
              const text = (await figs.nth(i).locator(".hm-tip:visible").textContent()) ?? "";
              const rt = JSON.parse(
                (await figs.nth(i).locator(":scope > script").textContent()) ?? "{}",
              );
              const texts: string[] = rt.series.flatMap((s: { text: string[] }) => s.text);
              if (!texts.some((x) => x && x !== "—" && text.includes(x)))
                problems.push(
                  `${engine.name()} ${v.variant} ${vp.width} tap ${i}: tip has no value of that panel: ${JSON.stringify(text.slice(0, 120))}`,
                );
            }
          }
          log.push(`${engine.name()} ${v.variant} ${vp.width} panels ${n} taps ${seq.length}`);
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  }
  await rm(dir, { recursive: true, force: true });
  console.log(log.join("\n"));
  console.log(`PROBLEMS ${problems.length}\n${problems.join("\n")}`);
  expect(problems).toEqual([]);
});
