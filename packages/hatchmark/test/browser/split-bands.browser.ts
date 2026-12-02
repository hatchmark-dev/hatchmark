/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "../node/fixture.js";

const fence = "```";
const BLOCKS = ["demand", "visits", "revenue"] as const;
const SELECTS: Record<string, string> = { demand: "region", revenue: "channel" };

function report(breaks: readonly string[]) {
  return [
    "---",
    "title: Report bands",
    "period: { asOf: '2026-06-30', range: all_time, compare: none }",
    "filters:",
    "  - { type: select, id: region, label: Region, column: region, options: [East, West] }",
    "  - { type: select, id: channel, label: Channel, column: channel, options: [Direct, Social] }",
    "---",
    ...BLOCKS.flatMap((id) => [
      "",
      ...(breaks.includes(id) ? ["---", ""] : []),
      `${fence}hatchmark`,
      "type: kpi",
      `id: ${id}`,
      `metric: ${id}`,
      fence,
    ]),
  ].join("\n");
}

const LAYOUTS: Record<string, string[]> = {
  shared: [],
  separate: ["revenue"],
  between: ["visits"],
};
const QUERIES =
  process.env.HM_SWEEP === "full"
    ? ["", "?region=West", "?channel=Social", "?region=West&channel=Social"]
    : ["", "?region=West&channel=Social"];

let roots: Record<string, string>;
let browser: Browser;
let origin: string;
let denied = new Set<string>();
const server = createServer(async (req, res) => {
  const [, site = "", ...rest] = new URL(req.url ?? "/", "http://localhost").pathname.split("/");
  const name = rest.at(-1) ?? "";
  if (site === "split" && rest.includes("_blocks") && denied.has(name.replace(/[@.].*$/, "")))
    return void res.writeHead(403).end();
  const relative = rest.join("/");
  const file = path.join(
    roots[site] ?? "",
    relative.endsWith("/") || relative === "" ? `${relative}index.html` : relative,
  );
  const type = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" }[
    path.extname(file)
  ];
  try {
    res
      .writeHead(200, { "Content-Type": type ?? "application/octet-stream" })
      .end(await readFile(file));
  } catch {
    res.writeHead(404).end();
  }
});

beforeAll(async () => {
  const files = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Report bands",
      timezone: "UTC",
      sources: {
        demand: { type: "csv", path: "demand.csv" },
        visits: { type: "csv", path: "visits.csv" },
        revenue: { type: "csv", path: "revenue.csv" },
      },
    },
    "demand.csv": "day,region,amount\n2026-06-10,East,21\n2026-06-11,West,34\n",
    "visits.csv": "day,amount\n2026-06-10,7\n2026-06-11,5\n",
    "revenue.csv": "day,channel,amount\n2026-06-10,Direct,10\n2026-06-11,Social,20\n",
    ...Object.fromEntries(
      BLOCKS.map((id) => [
        `metrics/${id}.yaml`,
        metric({ type: "aggregate", table: id, time: "day", aggregate: "sum", column: "amount" }),
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(LAYOUTS).map(([name, breaks]) => [`reports/${name}.md`, report(breaks)]),
    ),
  };
  const plain = await writeProject(files);
  const split = await writeProject(files);
  expect((await buildProject(plain.root)).code).toBe(0);
  expect((await buildProject(split.root, ["--split"])).code).toBe(0);
  roots = { plain: path.join(plain.root, "dist"), split: path.join(split.root, "dist") };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await removeProjects();
});

async function open(site: string, layout: string, query: string) {
  const page = await browser.newPage({ timezoneId: "UTC" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${origin}/${site}/${layout}/${query}`);
  await page.waitForFunction(() => "hatchmark" in window);
  await page.waitForLoadState("networkidle");
  return { page, errors };
}

const kpis = (page: Page) =>
  page
    .locator("main .hm-kpi:not([data-hm-restricted])")
    .evaluateAll((els) => els.map((el) => (el as HTMLElement).innerText.trim()));

async function controls(page: Page) {
  return Object.fromEntries(
    await Promise.all(
      Object.values(SELECTS).map(
        async (id) =>
          [id, await page.locator(`main [data-hm-select="${id}"]`).isVisible()] as const,
      ),
    ),
  );
}

const subsets = BLOCKS.reduce<string[][]>(
  (all, id) => [...all, ...all.map((s) => [...s, id])],
  [[]],
);

for (const layout of Object.keys(LAYOUTS)) {
  it(`keeps surviving blocks and their controls as in the whole build with any refused subset (${layout})`, async () => {
    for (const query of QUERIES) {
      const whole = await open("plain", layout, query);
      const all = await kpis(whole.page);
      const bands = await whole.page
        .locator("main [data-hm-filter-band]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-hm-filter-band")));
      await whole.page.close();
      expect(all).toHaveLength(BLOCKS.length);
      for (const refused of subsets) {
        denied = new Set(refused);
        const at = JSON.stringify({ query, refused });
        const { page, errors } = await open("split", layout, query);
        const kept = BLOCKS.flatMap((id, i) => (refused.includes(id) ? [] : [all[i]]));
        expect(await kpis(page), at).toEqual(kept);
        expect(
          await page
            .locator("main [data-hm-restricted]")
            .evaluateAll((els) => els.map((el) => el.getAttribute("data-hm-restricted"))),
          at,
        ).toEqual(BLOCKS.filter((id) => refused.includes(id)));
        expect(
          await page
            .locator("main [data-hm-filter-band]")
            .evaluateAll((els) => els.map((el) => el.getAttribute("data-hm-filter-band"))),
          at,
        ).toEqual(bands);
        const visible = await controls(page);
        for (const [block, select] of Object.entries(SELECTS))
          expect(visible[select], at).toBe(!refused.includes(block));
        expect(errors, at).toEqual([]);
        await page.close();
      }
    }
    denied = new Set();
  });
}

it("changes a surviving block when its control is used after a sibling is refused", async () => {
  for (const layout of Object.keys(LAYOUTS)) {
    denied = new Set(["demand"]);
    const { page } = await open("split", layout, "");
    await page.locator('[data-hm-select="channel"] [data-hm-option="Social"]').click();
    const whole = await open("plain", layout, "?channel=Social");
    const expected = (await kpis(whole.page)).slice(1);
    await whole.page.close();
    await expect.poll(() => kpis(page), { timeout: 2000 }).toEqual(expected);
    await page.close();
  }
  denied = new Set();
});
