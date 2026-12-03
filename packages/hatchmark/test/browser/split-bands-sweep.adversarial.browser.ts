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
const KPIS = ["demand", "visits", "revenue", "returns"] as const;
const BLOCKS = [...KPIS, "stores"] as const;
const STORE_FOLLOWERS = ["demand", "revenue", "returns", "stores"];
const REACH: Record<string, string[]> = {
  region: ["demand", "returns", "stores"],
  channel: ["revenue", "returns", "stores"],
};

function block(id: string) {
  if (id === "stores")
    return [
      fence + "hatchmark",
      "type: table",
      "id: stores",
      "title: Stores",
      "by: [store]",
      "metrics: [returns]",
      fence,
    ];
  return [fence + "hatchmark", "type: kpi", "id: " + id, "metric: " + id, fence];
}

function report(breaks: readonly string[], order: readonly string[]) {
  return [
    "---",
    "title: Report bands",
    "period: { asOf: '2026-06-30', range: all_time, compare: none }",
    "filters:",
    "  - { type: select, id: region, label: Region, column: region, options: [East, West] }",
    "  - { type: select, id: channel, label: Channel, column: channel, options: [Direct, Social] }",
    "---",
    ...order.flatMap((id) => ["", ...(breaks.includes(id) ? ["---", ""] : []), ...block(id)]),
  ].join("\n");
}

const LAYOUTS: Record<string, { breaks: string[]; order: string[] }> = {
  plain: { breaks: [], order: [...BLOCKS] },
  break_in_band: { breaks: ["revenue"], order: [...BLOCKS] },
  break_on_returns: { breaks: ["returns"], order: [...BLOCKS] },
  interleaved: { breaks: ["visits"], order: ["visits", "demand", "revenue", "stores", "returns"] },
};
const FULL = process.env.HM_SWEEP === "full";
const QUERIES = FULL
  ? ["", "?region=West&channel=Social", "?store=S2", "?store=S1&region=East"]
  : ["?region=West&channel=Social", "?store=S1&region=East"];

let roots: Record<string, string>;
let browser: Browser;
let origin: string;
let denied = new Map<string, string>();
const server = createServer(async (req, res) => {
  const [, site = "", ...rest] = new URL(req.url ?? "/", "http://localhost").pathname.split("/");
  const name = rest.at(-1) ?? "";
  const mode =
    site === "split" && rest.includes("_blocks")
      ? (denied.get(name.replace(/\.json$/, "")) ?? denied.get(name.replace(/[@.].*$/, "")))
      : undefined;
  if (mode === "403") return void res.writeHead(403).end();
  if (mode === "404") return void res.writeHead(404).end();
  if (mode === "html")
    return void res
      .writeHead(200, { "Content-Type": "text/html" })
      .end("<!doctype html><p>Sign in");
  const relative = rest.join("/");
  const file = path.join(
    roots[site] ?? "",
    relative.endsWith("/") || relative === "" ? relative + "index.html" : relative,
  );
  const type = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" }[
    path.extname(file)
  ];
  try {
    const body = await readFile(file);
    res
      .writeHead(200, { "Content-Type": type ?? "application/octet-stream" })
      .end(mode === "truncated" ? body.subarray(0, body.length >> 1) : body);
  } catch {
    res.writeHead(404).end();
  }
});

beforeAll(async () => {
  const files = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      telemetry: false,
      name: "Report bands",
      timezone: "UTC",
      sources: {
        demand: { type: "csv", path: "demand.csv" },
        visits: { type: "csv", path: "visits.csv" },
        revenue: { type: "csv", path: "revenue.csv" },
        returns: { type: "csv", path: "returns.csv" },
      },
    },
    "demand.csv":
      "day,region,store,amount\n2026-06-10,East,S1,21\n2026-06-11,West,S2,34\n2026-06-12,West,S1,5\n",
    "visits.csv": "day,amount\n2026-06-10,7\n2026-06-11,5\n",
    "revenue.csv":
      "day,channel,store,amount\n2026-06-10,Direct,S1,10\n2026-06-11,Social,S2,20\n2026-06-12,Social,S1,3\n",
    "returns.csv":
      "day,region,channel,store,amount\n2026-06-10,East,Direct,S1,4\n2026-06-11,West,Social,S2,9\n2026-06-12,West,Direct,S1,2\n2026-06-13,East,Social,S2,6\n",
    ...Object.fromEntries(
      KPIS.map((id) => [
        "metrics/" + id + ".yaml",
        {
          ...metric({
            type: "aggregate",
            table: id,
            time: "day",
            aggregate: "sum",
            column: "amount",
          }),
          label: id.toUpperCase(),
        },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(LAYOUTS).map(([name, l]) => [
        "reports/" + name + ".md",
        report(l.breaks, l.order),
      ]),
    ),
  };
  const plain = await writeProject(files);
  const split = await writeProject(files);
  const built = await Promise.all([
    buildProject(plain.root),
    buildProject(split.root, ["--split"]),
  ]);
  expect(built.map((b) => b.code)).toEqual([0, 0]);
  roots = { plain: path.join(plain.root, "dist"), split: path.join(split.root, "dist") };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  browser = await chromium.launch();
}, 240_000);

afterAll(async () => {
  await browser?.close();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await removeProjects();
});

async function open(site: string, layout: string, query: string) {
  const page = await browser.newPage({ timezoneId: "UTC" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(origin + "/" + site + "/" + layout + "/" + query);
  await page.waitForFunction(() => "hatchmark" in window);
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));
  return { page, errors };
}

async function look(page: Page) {
  return page.evaluate(() => {
    const cards: Record<string, string> = {};
    const restricted: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      "main .hm-kpi, main section[aria-labelledby], main [data-hm-restricted]",
    )) {
      if (el.closest("[hidden]")) continue;
      if (el.dataset.hmRestricted !== undefined) {
        if (!restricted.includes(el.dataset.hmRestricted)) restricted.push(el.dataset.hmRestricted);
        continue;
      }
      const text = el.innerText.trim();
      const key = el.classList.contains("hm-kpi") ? text.split("\n")[0]?.toLowerCase() : "stores";
      if (key) cards[key] = text;
    }
    const bands = [...document.querySelectorAll<HTMLElement>("main [data-hm-filter-band]")].map(
      (b) => b.dataset.hmFilterBand,
    );
    const controls: Record<string, boolean> = {};
    for (const id of ["region", "channel"]) {
      const el = document.querySelector<HTMLElement>('main [data-hm-select="' + id + '"]');
      controls[id] = el !== null && el.checkVisibility();
    }
    const where: Record<string, string> = {};
    for (const id of ["region", "channel"]) {
      const el = document.querySelector<HTMLElement>('main [data-hm-select="' + id + '"]');
      const band = el?.closest(".hm-band");
      where[id] = band
        ? [...band.querySelectorAll<HTMLElement>(".hm-kpi, section[aria-labelledby]")]
            .map((c) => c.innerText.split("\n")[0]?.toLowerCase() ?? "")
            .join(",")
        : "none";
    }
    return {
      cards,
      restricted: restricted.sort(),
      bands,
      controls,
      where,
      picks: document.querySelector("[data-hm-picks]")?.textContent ?? "",
      url: location.search,
    };
  });
}

const subsets = BLOCKS.reduce<string[][]>(
  (all, id) => [...all, ...all.map((s) => [...s, id])],
  [[]],
).filter((s) => FULL || s.length <= 1 || s.length >= BLOCKS.length - 1);
const MODES = ["403", "404", "truncated", "html"];

for (const layout of Object.keys(LAYOUTS)) {
  it("surviving blocks, bands and controls match the whole build (" + layout + ")", {
    timeout: 600_000,
  }, async () => {
    const failures: unknown[] = [];
    for (const query of QUERIES) {
      const whole = await open("plain", layout, query);
      const w = await look(whole.page);
      await whole.page.close();
      expect(Object.keys(w.cards).sort()).toEqual([...BLOCKS].sort());
      let n = 0;
      for (const refused of subsets) {
        n++;
        denied = new Map(refused.map((id, i) => [id, MODES[(i + n) % MODES.length] as string]));
        const { page, errors } = await open("split", layout, query);
        const s = await look(page);
        await page.close();
        const at = { layout, query, refused: Object.fromEntries(denied) };
        const kept = Object.fromEntries(
          Object.entries(w.cards).filter(([k]) => !refused.includes(k)),
        );
        const controls = Object.fromEntries(
          Object.entries(REACH).map(([id, blocks]) => [
            id,
            blocks.some((b) => !refused.includes(b)),
          ]),
        );
        const problems: string[] = [];
        if (JSON.stringify(s.cards) !== JSON.stringify(kept))
          problems.push("cards " + JSON.stringify(s.cards) + " vs " + JSON.stringify(kept));
        if (JSON.stringify(s.restricted) !== JSON.stringify([...refused].sort()))
          problems.push(
            "restricted " + JSON.stringify(s.restricted) + " vs " + JSON.stringify(refused),
          );
        if (JSON.stringify(s.bands) !== JSON.stringify(w.bands))
          problems.push("bands " + JSON.stringify(s.bands) + " vs " + JSON.stringify(w.bands));
        if (JSON.stringify(s.controls) !== JSON.stringify(controls))
          problems.push(
            "controls " + JSON.stringify(s.controls) + " vs " + JSON.stringify(controls),
          );
        const unpicked = STORE_FOLLOWERS.every((b) => refused.includes(b));
        const params = new URLSearchParams(w.url);
        if (unpicked) params.delete("store");
        const url = unpicked ? (params.size === 0 ? "" : `?${params}`) : w.url;
        const picks = unpicked ? "" : w.picks;
        if (s.picks !== picks) problems.push("picks " + s.picks + " vs " + picks);
        if (s.url !== url) problems.push("url " + s.url + " vs " + url);
        if (errors.length) problems.push("errors " + errors.join(" | "));
        if (problems.length) failures.push({ ...at, problems });
      }
    }
    expect(failures).toEqual([]);
  });
}

it("controls of a surviving block work after siblings are refused, and a pick follows", {
  timeout: 300_000,
}, async () => {
  const failures: unknown[] = [];
  for (const layout of Object.keys(LAYOUTS)) {
    for (const refused of [
      ["demand"],
      ["revenue"],
      ["demand", "revenue"],
      ["stores"],
      ["returns"],
    ]) {
      denied = new Map(refused.map((id) => [id, "403"]));
      const { page } = await open("split", layout, "");
      for (const [id, key] of [
        ["region", "West"],
        ["channel", "Social"],
      ] as const) {
        const opt = page.locator(
          'main [data-hm-select="' + id + '"] [data-hm-option="' + key + '"]',
        );
        if (await opt.isVisible()) await opt.click();
        await page.waitForTimeout(300);
      }
      const row = page.locator('table[data-hm-pick="store"] tr[data-hm-k="S1"] .hm-pick-b');
      if (await row.isVisible()) await row.click();
      await page.waitForTimeout(500);
      const s = await look(page);
      await page.close();
      denied = new Map();
      const whole = await open("plain", layout, s.url);
      const w = await look(whole.page);
      await whole.page.close();
      const kept = Object.fromEntries(
        Object.entries(w.cards).filter(([k]) => !refused.includes(k)),
      );
      if (
        JSON.stringify(s.cards) !== JSON.stringify(kept) ||
        JSON.stringify(s.restricted) !== JSON.stringify([...refused].sort()) ||
        s.picks !== w.picks
      )
        failures.push({
          layout,
          refused,
          url: s.url,
          split: s.cards,
          restricted: s.restricted,
          whole: kept,
          picks: [s.picks, w.picks],
        });
    }
  }
  expect(failures).toEqual([]);
});
