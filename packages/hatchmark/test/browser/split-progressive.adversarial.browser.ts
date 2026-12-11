import { readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, copyProject } from "../node/fixture.js";

const FULL = process.env.HM_SWEEP === "full";
const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const NAMES = FULL
  ? ["northwind-cloud", "grid-report", "the-ledger", "meridian-pay", "harbor-hotels"]
  : ["northwind-cloud", "grid-report"];
const SEEDS = FULL ? 8 : 2;
const MAX_DELAY = FULL ? 1500 : 600;

interface Plan {
  delay: (part: string) => number;
  refuse: ReadonlySet<string>;
  engineDelay: number;
  engineMissing: boolean;
}

interface Drawn {
  pending: boolean;
  html: string;
  zoomless: string;
}

const types: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".woff2": "font/woff2",
};
const roots = new Map<string, string>();
let plan: Plan = { delay: () => 0, refuse: new Set(), engineDelay: 0, engineMissing: false };
let browser: Browser;
let origin: string;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const server = createServer(async (req, res) => {
  const [, site, ...rest] = new URL(req.url ?? "/", "http://localhost").pathname.split("/");
  const tail = rest.join("/");
  const file = path.join(
    roots.get(site ?? "") ?? "/nonexistent",
    tail === "" || tail.endsWith("/") ? `${tail}index.html` : tail,
  );
  if (tail.includes("/_blocks/")) {
    const part = (tail.split("/_blocks/")[1] ?? "").replace(/\.json$/, "");
    await sleep(plan.delay(part));
    if (plan.refuse.has(part.split("@")[0] ?? "")) return void res.writeHead(403).end();
  } else if (/hatchmark-periods[^/]*\.js$/.test(tail)) {
    if (plan.engineMissing) return void res.writeHead(404).end();
    await sleep(plan.engineDelay);
  }
  try {
    const body = await readFile(file);
    res
      .writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" })
      .end(body);
  } catch {
    res.writeHead(404).end();
  }
});

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function record(): void {
  const strip = (html: string) =>
    html.replace(
      /\s(id|aria-labelledby|aria-describedby|clip-path|href|for|aria-controls|data-hm-href|data-hm-set|data-hm-page|tabindex)="[^"]*"/g,
      "",
    );
  const take = (): Drawn[] => {
    const main = document.querySelector("main");
    return [...(main?.querySelectorAll(".hm-kpi, section.hm-card") ?? [])]
      .filter((node) => !node.parentElement?.closest(".hm-kpi, section.hm-card"))
      .map((node) => ({
        pending: node.hasAttribute("data-hm-pending"),
        html: strip(node.outerHTML),
        zoomless: strip(
          node.outerHTML.replace(
            /<script type="application\/json" data-hm-zoom[^>]*>.*?<\/script>/s,
            "",
          ),
        ),
      }));
  };
  const own = window as unknown as { paints: Drawn[][]; take: () => Drawn[] };
  own.paints = [];
  own.take = take;
  document.addEventListener("DOMContentLoaded", () => {
    const main = document.querySelector("main");
    if (!main) return;
    own.paints.push(take());
    new MutationObserver((changes) => {
      if (changes.some((change) => change.type === "childList")) own.paints.push(take());
    }).observe(main, { childList: true, subtree: true });
  });
}

async function load(url: string) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.addInitScript(record);
  await page.goto(url, { waitUntil: "load" });
  await page
    .waitForFunction(() => document.querySelectorAll("main [data-hm-pending]").length === 0, null, {
      timeout: 15_000,
    })
    .catch(() => {});
  await page.waitForLoadState("networkidle");
  await sleep(300);
  const result = await page.evaluate(() => {
    const own = window as unknown as { paints: Drawn[][]; take: () => Drawn[] };
    return {
      paints: own.paints,
      settled: own.take(),
      pending: document.querySelectorAll("main [data-hm-pending]").length,
    };
  });
  await page.close();
  return { ...result, errors };
}

beforeAll(async () => {
  for (const name of NAMES) {
    const root = await copyProject(path.join(EXAMPLES, name), `hatchmark-progressive-${name}-`);
    const result = await buildProject(root, ["--split"]);
    expect(result.code, JSON.stringify(result.report)).toBe(0);
    roots.set(name, path.join(root, "dist"));
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
}, 240_000);

afterAll(async () => {
  await browser?.close();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dist of roots.values()) await rm(path.dirname(dist), { recursive: true, force: true });
});

async function pagesOf(name: string): Promise<{ page: string; parts: string[] }[]> {
  const dist = roots.get(name) as string;
  const found = [];
  for (const page of await readdir(dist)) {
    const blocks = path.join(dist, page, "_blocks");
    if (!(await stat(blocks).catch(() => undefined))) continue;
    found.push({ page, parts: (await readdir(blocks)).map((f) => f.replace(/\.json$/, "")) });
  }
  return found;
}

describe(`progressive split paints against the gated final fill (HM_SWEEP=full for more examples and seeds)`, () => {
  it.each(NAMES)(
    "%s: every drawn block equals its final fill, and the settled pages match",
    async (name) => {
      const pages = await pagesOf(name);
      expect(pages.length).toBeGreaterThan(0);
      for (const { page, parts } of pages) {
        const mains = parts.filter((part) => !part.includes("@"));
        for (let seed = 1; seed <= SEEDS; seed++) {
          const next = random(seed * 7919 + page.length);
          const delays = new Map(parts.map((part) => [part, Math.floor(next() * MAX_DELAY)]));
          const refuse = new Set(seed % 2 === 0 ? mains.filter(() => next() < 0.35) : []);
          plan = {
            delay: (part) => delays.get(part) ?? 0,
            refuse,
            engineDelay: Math.floor(next() * 300),
            engineMissing: false,
          };
          const where = `${name}/${page} seed ${seed} refused [${[...refuse].join(", ")}]`;
          const gated = await load(`${origin}/${name}/${page}/?sweep=1`);
          const progressive = await load(`${origin}/${name}/${page}/`);
          expect([...gated.errors, ...progressive.errors], where).toEqual([]);
          expect(progressive.pending, where).toBe(0);
          const fill = gated.paints.find((paint, i) => i > 0 && paint.every((b) => !b.pending));
          expect(fill, where).toBeDefined();
          const final = new Set(fill?.map((b) => b.html));
          const finalZoomless = new Set(fill?.map((b) => b.zoomless));
          for (const [i, paint] of progressive.paints.entries()) {
            if (i === 0 || paint.every((b) => !b.pending)) continue;
            for (const block of paint) {
              if (block.pending || final.has(block.html)) continue;
              expect(
                finalZoomless.has(block.zoomless),
                `${where} paint ${i}: ${block.html.slice(0, 160)}`,
              ).toBe(true);
            }
          }
          expect(
            progressive.settled.map((b) => b.html),
            where,
          ).toEqual(gated.settled.map((b) => b.html));
        }
      }
    },
    600_000,
  );
});

describe("a period engine that fails to load", () => {
  for (const suffix of ["", "?sweep=1", "#top"])
    it(`ends the busy state with an alert and draws nothing (${suffix || "bare"})`, async () => {
      plan = { delay: () => 0, refuse: new Set(), engineDelay: 0, engineMissing: true };
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      try {
        await page.goto(`${origin}/northwind-cloud/revenue/${suffix}`, {
          waitUntil: "networkidle",
        });
        expect(
          await page.evaluate(() => ({
            alert: document.querySelector(".hm-load-failed[role=alert]")?.textContent ?? null,
            busy: document.querySelectorAll("[aria-busy=true]").length,
            drawn: document.querySelectorAll("main .hm-kpi:not(.hm-pending)").length,
          })),
        ).toEqual({
          alert: "This page's data didn't load. Reload the page to try again.",
          busy: 0,
          drawn: 0,
        });
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    });
});
