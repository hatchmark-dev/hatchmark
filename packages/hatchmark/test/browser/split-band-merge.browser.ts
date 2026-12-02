/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "../node/fixture.js";

const fence = "```";
const BLOCKS = ["demand", "visits", "revenue"] as const;

function report(breaks: readonly string[]) {
  return [
    "---",
    "title: Report bands",
    "period: { asOf: '2026-06-30', range: all_time, compare: none }",
    "filters:",
    "  - { type: select, id: region, label: Region, column: region, options: [East, West] }",
    "  - { type: select, id: channel, label: Channel, column: channel, options: [Direct, Social] }",
    "---",
    ...BLOCKS.flatMap((id) =>
      id === "visits"
        ? [
            "",
            fence + "hatchmark",
            "type: text",
            "id: visits",
            "markdown: Visits were {{visits}}.",
            fence,
          ]
        : [
            "",
            ...(breaks.includes(id) ? ["---", ""] : []),
            `${fence}hatchmark`,
            "type: kpi",
            `id: ${id}`,
            `metric: ${id}`,
            fence,
          ],
    ),
  ].join("\n");
}

const LAYOUTS: Record<string, string[]> = {
  shared: [],
  separate: ["revenue"],
  between: ["visits"],
};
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
  let separatorStatus: number | undefined;
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("response", (r) => {
    if (r.url().endsWith("/_blocks/visits.json")) separatorStatus = r.status();
  });
  await page.goto(`${origin}/${site}/${layout}/${query}`);
  await page.waitForFunction(() => "hatchmark" in window);
  await page.waitForLoadState("networkidle");
  return { page, errors, separatorStatus };
}

it("keeps both filters usable when the non-KPI separator is refused", async () => {
  async function exercise(site: string, refuse: string[]) {
    denied = new Set(refuse);
    const { page, errors, separatorStatus } = await open(site, "shared", "");
    try {
      if (site === "split") expect(separatorStatus).toBe(refuse.length === 0 ? 200 : 403);
      expect(await page.locator("main .hm-kpi-value").allTextContents()).toEqual(["21", "10"]);
      const bands = await page
        .locator("main [data-hm-filter-band]")
        .evaluateAll((els) =>
          els.map((el) => [
            el.getAttribute("data-hm-filter-band"),
            Boolean(el.closest("[hidden]")),
          ]),
        );
      expect(bands, JSON.stringify({ site, refuse })).toEqual([
        ["region", false],
        ["channel", false],
      ]);
      for (const [filter, option] of [
        ["region", "West"],
        ["channel", "Social"],
      ]) {
        await page
          .locator(`[data-hm-select="${filter}"] [data-hm-option="${option}"]`)
          .click({ timeout: 2000 });
      }
      expect(errors).toEqual([]);
      await expect
        .poll(() => page.locator("main .hm-kpi-value").allTextContents(), { timeout: 2000 })
        .toEqual(["34", "20"]);
    } finally {
      await page.close();
    }
  }
  await exercise("plain", []);
  await exercise("split", []);
  await exercise("split", ["visits"]);
});
