/// <reference lib="dom" />
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { buildProject, copyProject, removeProjects } from "../node/fixture.js";
import { CROWDED_GROUPED_BARS } from "./visual-qa/fixtures.js";
import type { Finding, Limits, Mark, Ring, Rule, TextItem } from "./visual-qa/inspect.js";

const LIMITS: Limits = { minSize: 12, clipSlack: 1, overlap: 1, labelGap: 2.5 };

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
] as const;
const THEMES = ["light", "dark"] as const;
const FOCUS_STOPS = 6;
const SHEET_TILES = 120;

interface Known {
  page: RegExp;
  viewports: string[];
  rule: Rule;
  scope: RegExp;
  text: RegExp;
  atLeast: number;
  reason: string;
}

const KNOWN: Known[] = [
  {
    page: /^(gallery\/map-us-tiles-(hex|narrow|square)|examples\/the-ledger\/(job-market\/)?index\.html)$/,
    viewports: ["1440", "390"],
    rule: "contrast",
    scope: /^svg hm-card hm-map-card hm-map-tiles$/,
    text: /^[A-Z]{2}$/,
    atLeast: 3,
    reason: "tile codes are light on mid-tone tiles wherever light text reaches 3:1",
  },
];

const tolerated = (k: Known, page: string, viewport: string, f: Finding) =>
  k.page.test(page) &&
  k.viewports.includes(viewport) &&
  k.rule === f.rule &&
  k.scope.test(f.scope ?? "") &&
  k.text.test(f.text) &&
  (f.measure ?? Number.NEGATIVE_INFINITY) >= k.atLeast;

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const OUT = path.join(ROOT, "test-results", "visual-qa");
const EXAMPLES = path.join(ROOT, "examples");

interface Target {
  name: string;
  path: string;
}

interface Flag extends Finding {
  page: string;
  viewport: string;
  theme: string;
  known: boolean;
  crop?: string;
}

const galleryTargets: Target[] = [
  ...GALLERY.map((v) => ({ name: `gallery/${v.variant}`, path: `gallery/${v.variant}.html` })),
  { name: "fixture/crowded-grouped-bars", path: "gallery/crowded-grouped-bars.html" },
];
const exampleNames = (await readdir(EXAMPLES, { withFileTypes: true }))
  .filter((d) => d.isDirectory() && d.name !== "embed")
  .map((d) => d.name);

let browser: Browser;
let server: Server;
let origin: string;
let dir: string;
let script: string;
const copies: string[] = [];
const exampleTargets = new Map<string, Target[]>();
const flags: Flag[] = [];

async function inspector(): Promise<string> {
  const out = await build({
    stdin: {
      contents: 'import * as qa from "./visual-qa/inspect.ts"; globalThis.hmQa = qa;',
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "iife",
    write: false,
  });
  return out.outputFiles[0]?.text ?? "";
}

async function htmlFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".html"))
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)))
    .sort();
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-qa-"));
  const gallery = path.join(dir, "gallery");
  await mkdir(gallery);
  const assetDir = new URL("../../assets/", import.meta.url);
  await cp(new URL("runtime/hatchmark.js", assetDir), path.join(gallery, "hatchmark.js"));
  const fonts: Record<string, string> = {};
  for (const font of FONT_FILES) {
    await cp(new URL(`fonts/${font.file}`, assetDir), path.join(gallery, font.file));
    fonts[font.file] = font.file;
  }
  const assets = { assets: { runtime: "hatchmark.js", fonts } };
  for (const v of GALLERY) {
    await writeFile(path.join(gallery, `${v.variant}.html`), renderDashboardPage(v.data, assets));
  }
  await writeFile(
    path.join(gallery, "crowded-grouped-bars.html"),
    renderDashboardPage(CROWDED_GROUPED_BARS, assets),
  );
  for (const name of exampleNames) {
    const root = await copyProject(path.join(EXAMPLES, name), `hatchmark-qa-${name}-`);
    copies.push(root);
    expect((await buildProject(root)).code, name).toBe(0);
    const target = path.join(dir, "examples", name);
    await cp(path.join(root, "dist"), target, { recursive: true });
    exampleTargets.set(
      name,
      (await htmlFiles(target)).map((file) => ({
        name: `examples/${name}/${file}`,
        path: `examples/${name}/${file}`,
      })),
    );
  }
  script = await inspector();
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    let file = path.join(dir, decodeURIComponent(url.pathname));
    if (url.pathname.endsWith("/")) file = path.join(file, "index.html");
    readFile(file).then(
      (body) => {
        const type = file.endsWith(".html")
          ? "text/html; charset=utf-8"
          : file.endsWith(".js")
            ? "text/javascript"
            : file.endsWith(".woff2")
              ? "font/woff2"
              : file.endsWith(".json")
                ? "application/json"
                : "application/octet-stream";
        res.writeHead(200, { "content-type": type }).end(body);
      },
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await writeSheet();
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
  for (const root of copies) await rm(root, { recursive: true, force: true });
  await removeProjects();
}, 120_000);

type Qa = typeof import("./visual-qa/inspect.js");

async function open(
  target: Target,
  viewport: (typeof VIEWPORTS)[number],
  theme: string,
): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width: viewport.width, height: viewport.height },
    colorScheme: theme as "light" | "dark",
    reducedMotion: "reduce",
  });
  await page.goto(`${origin}/${target.path}?theme=${theme}`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState("networkidle");
  await page.addScriptTag({ content: script });
  return page;
}

function stale(target: Target, found: Flag[]): string[] {
  return KNOWN.filter(
    (k) => k.page.test(target.name) && !found.some((f) => tolerated(k, target.name, f.viewport, f)),
  ).map(
    (k) =>
      target.name +
      " no longer shows a known " +
      k.rule +
      " finding (" +
      k.reason +
      "); remove it from KNOWN",
  );
}

async function scan(page: Page): Promise<{ findings: Finding[]; shot: string }> {
  const capture = async () => (await page.screenshot({ fullPage: true })).toString("base64");
  const { items, findings } = await page.evaluate(
    (limits) => (globalThis as unknown as { hmQa: Qa }).hmQa.inspect(limits),
    LIMITS,
  );
  const marks = await page.evaluate(() => (globalThis as unknown as { hmQa: Qa }).hmQa.marks());
  await page.evaluate(() => (globalThis as unknown as { hmQa: Qa }).hmQa.hideText());
  const blank = await capture();
  const low = await page.evaluate(
    ([all, png]) =>
      (globalThis as unknown as { hmQa: Qa }).hmQa.contrast(all as TextItem[], png as string),
    [items, blank] as const,
  );
  await page.evaluate(() => (globalThis as unknown as { hmQa: Qa }).hmQa.hideMarks());
  const ground = await capture();
  const faint = await page.evaluate(
    ([all, png]) =>
      (globalThis as unknown as { hmQa: Qa }).hmQa.markContrast(all as Mark[], png as string),
    [marks, ground] as const,
  );
  await page.evaluate(() => {
    (globalThis as unknown as { hmQa: Qa }).hmQa.showMarks();
    (globalThis as unknown as { hmQa: Qa }).hmQa.showText();
  });
  const shot = await capture();
  const rings: Ring[] = [];
  for (let i = 0; i < FOCUS_STOPS; i++) {
    await page.keyboard.press("Tab");
    const ring = await page.evaluate(() =>
      (globalThis as unknown as { hmQa: Qa }).hmQa.focusRing(),
    );
    if (ring && !rings.some((r) => r.id === ring.id)) rings.push(ring);
  }
  const unseen = await page.evaluate(
    ([all, png]) =>
      (globalThis as unknown as { hmQa: Qa }).hmQa.ringContrast(all as Ring[], png as string),
    [rings, blank] as const,
  );
  return { findings: [...findings, ...low, ...faint, ...unseen], shot };
}

async function check(target: Target): Promise<Flag[]> {
  const found: Flag[] = [];
  for (const viewport of VIEWPORTS) {
    for (const theme of THEMES) {
      const page = await open(target, viewport, theme);
      try {
        const { findings: all, shot } = await scan(page);
        if (all.length === 0) continue;
        const tiles = await page.evaluate(
          ([png, list]) =>
            (globalThis as unknown as { hmQa: Qa }).hmQa.crops(
              png as string,
              list as Finding[],
              24,
            ),
          [shot, all] as const,
        );
        all.forEach((f, i) => {
          const known = KNOWN.some((k) => tolerated(k, target.name, viewport.name, f));
          found.push({
            ...f,
            page: target.name,
            viewport: viewport.name,
            theme,
            known,
            crop: tiles[i] as string,
          });
        });
      } finally {
        await page.close();
      }
    }
  }
  flags.push(...found);
  return found;
}

const summary = (f: Flag) => `${f.rule} ${f.viewport}/${f.theme} "${f.text}": ${f.detail}`;

async function writeSheet(): Promise<void> {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await writeFile(
    path.join(OUT, "findings.json"),
    JSON.stringify(
      flags.map(({ crop: _, ...f }) => f),
      null,
      2,
    ),
  );
  if (flags.length === 0 || !browser) return;
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const tile = (f: Flag) =>
    `<figure class="${f.known ? "known" : "new"}"><img src="${f.crop}"><figcaption><b>${esc(f.rule)}</b> ${esc(f.page)} · ${f.viewport} ${f.theme}<br>${esc(f.text)}<br><i>${esc(f.detail)}${f.known ? " (known)" : ""}</i></figcaption></figure>`;
  const ordered = [...flags.filter((f) => !f.known), ...flags.filter((f) => f.known)];
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  for (let start = 0; start < ordered.length; start += SHEET_TILES) {
    await page.setContent(
      `<style>body{margin:16px;font:12px system-ui;background:#f4f4f5;display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start}figure{margin:0;padding:8px;background:#fff;border:2px solid #e5004c;width:360px}figure.known{border-color:#a1a1aa}img{display:block;max-width:360px;max-height:200px;object-fit:contain;object-position:left top;background:repeating-conic-gradient(#ddd 0 25%,#fff 0 50%) 0/12px 12px}figcaption{margin-top:6px;word-break:break-word}</style>${ordered
        .slice(start, start + SHEET_TILES)
        .map(tile)
        .join("")}`,
    );
    const name = start === 0 ? "contact-sheet.png" : `contact-sheet-${start / SHEET_TILES + 1}.png`;
    await page.screenshot({ path: path.join(OUT, name), fullPage: true });
  }
  await page.close();
}

describe.concurrent("rendered pages read cleanly at 1440 and 390 px, light and dark", () => {
  it.each(galleryTargets.map((t) => [t.name, t] as const))("%s", async (_, target) => {
    const found = await check(target);
    expect(found.filter((f) => !f.known).map(summary)).toEqual([]);
    expect(stale(target, found)).toEqual([]);
  });

  it.each(exampleNames)("examples/%s", async (name) => {
    const targets = exampleTargets.get(name) ?? [];
    expect(targets.length, name).toBeGreaterThan(0);
    const found: Flag[] = [];
    const missing: string[] = [];
    for (const target of targets) {
      const flagged = await check(target);
      found.push(...flagged);
      missing.push(...stale(target, flagged));
    }
    expect(found.filter((f) => !f.known).map((f) => `${f.page} ${summary(f)}`)).toEqual([]);
    expect(missing).toEqual([]);
  });
});

const SAMPLES = `<style>:root{--hm-c1:#2563eb;--hm-c2:#d4d4d8}body{margin:20px;font:12px/16px sans-serif;color:#18181b;background:#fff}div{margin:8px 0}button{font:inherit;border:0;background:none;margin-right:12px}button:focus-visible{outline:2px solid #2563eb;outline-offset:2px}button.pale:focus-visible{outline-color:#d4d4d8}</style>
<div><button>Strong ring</button><button class="pale">Pale ring</button></div>
<div id="clip" style="width:60px;overflow:hidden;white-space:nowrap">Quarterly revenue by region</div>
<div id="ellipsis" style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Quarterly revenue by region</div>
<div id="small" style="font-size:10px">Ten pixel note</div>
<div id="eleven" style="font-size:11px">Eleven pixel note</div>
<div id="twelve" style="font-size:12px">Twelve pixel note</div>
<div id="faint" style="color:#999">Faint caption</div>
<div id="passing" style="color:#767676">Passing caption</div>
<div style="color:#000;background:currentColor"><span style="color:#fff">White on a currentColor ground</span></div>
<div style="color:#000;background:currentColor"><span style="color:#111">Near black on a currentColor ground</span></div>
<svg width="300" height="190" style="display:block" font-family="sans-serif" font-size="12">
  <text x="270" y="20" fill="#18181b">Cut off</text>
  <text x="10" y="50" fill="#18181b">$1,204</text>
  <text x="30" y="54" fill="#18181b">$988</text>
  <text x="10" y="80" fill="#18181b">€269</text>
  <text x="10" y="90" fill="#18181b">€328</text>
  <text x="140" y="80" fill="#18181b">€412</text>
  <text x="140" y="98" fill="#18181b">€341</text>
  <rect x="10" y="110" width="40" height="20" fill="#2563eb"/>
  <text x="30" y="124" fill="#18181b">Straddle</text>
  <rect x="140" y="110" width="120" height="20" fill="#1e3a8a"/>
  <text x="150" y="124" fill="#fff">Inside a bar</text>
  <path d="M10 160 L120 160" stroke="#2563eb" stroke-width="2" fill="none"/>
  <text x="20" y="164" fill="#18181b">Crossed</text>
  <text x="150" y="164" fill="#18181b" stroke="#fff" stroke-width="3" paint-order="stroke">Haloed</text>
  <path d="M140 160 L260 160" stroke="#2563eb" stroke-width="2" fill="none"/>
  <rect x="10" y="175" width="60" height="10" fill="#d4d4d8"/>
</svg>
<svg width="100" height="30" style="display:block;overflow:hidden" font-family="sans-serif" font-size="12">
  <text x="9000" y="20" fill="#18181b">Out of frame</text>
</svg>
<svg width="300" height="60" viewBox="0 0 30 6" style="display:block" font-family="sans-serif">
  <text x="1" y="2" font-size="1.2" fill="#18181b">Scaled to twelve</text>
  <text x="1" y="5" font-size="1" fill="#18181b">Scaled to ten</text>
</svg>
<svg width="300" height="50" style="display:block" font-family="sans-serif">
  <text x="10" y="60" font-size="20" transform="scale(1 .5)" fill="#18181b">Squashed ten</text>
</svg>
<div class="hm-card hm-map-card"><svg width="100" height="30" style="display:block" font-family="sans-serif" font-size="12"><text x="10" y="20" fill="#888888">ZZ</text></svg><svg class="hm-map-layer hm-map-tiles" width="100" height="30" style="display:block" font-family="sans-serif" font-size="12"><text x="10" y="20" fill="#888888">ZZ</text></svg></div>`;

describe("the checker itself", () => {
  it("tolerates a known finding only for its own labels, elements, widths and severity", () => {
    const at = (rule: Rule, text: string, measure: number, scope: string): Finding => ({
      rule,
      text,
      box: { left: 0, top: 0, right: 1, bottom: 1 },
      detail: "",
      measure,
      scope,
    });
    const palette: Known = {
      page: /^gallery\/scatter-color-(long-labels|narrow|other|regions)$/,
      viewports: ["1440", "390"],
      rule: "contrast",
      scope: /^(svg|html) hm-card hm-scatter$/,
      text: /^series colour c[2357] #[0-9a-f]{6}$/,
      atLeast: 2.1,
      reason: "a sample entry",
    };
    const map = "svg hm-card hm-map-card hm-map-tiles";
    const [codes] = KNOWN as [Known];
    const hex = "gallery/map-us-tiles-hex";
    expect(tolerated(codes, hex, "1440", at("contrast", "ZZ", 3.54, map))).toBe(true);
    expect(tolerated(codes, hex, "1440", at("contrast", "ZZ", 2.9, map))).toBe(false);
    expect(
      tolerated(codes, hex, "1440", at("contrast", "ZZ", 3.54, "svg hm-card hm-map-card")),
    ).toBe(false);
    expect(
      tolerated(
        codes,
        "examples/the-ledger/other/index.html",
        "1440",
        at("contrast", "ZZ", 3.54, map),
      ),
    ).toBe(false);
    const scatter = "gallery/scatter-color-other";
    const dots = "svg hm-card hm-scatter";
    expect(
      tolerated(palette, scatter, "1440", at("contrast", "series colour c3 #06848d", 2.75, dots)),
    ).toBe(true);
    expect(
      tolerated(palette, scatter, "1440", at("contrast", "series colour c3 #06848d", 1.8, dots)),
    ).toBe(false);
    expect(
      tolerated(palette, scatter, "1440", at("contrast", "series colour c1 #2f5fd0", 2.75, dots)),
    ).toBe(false);
  });

  it("measures straight series strokes, keeps the worst mark and checks every focus stop", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
    try {
      await page.setContent(
        `<style>:root{--hm-c1:#5d7bdc;--hm-c2:#cccccc;--hm-c3:#c8c8c8;--hm-c4:#06848d;--hm-c5:#06848c;--hm-c6:#06848b;--hm-c7:#dde9f5}body{margin:20px;background:#fff;font:12px sans-serif}button{font:inherit;border:0;background:none;margin-right:12px}button:focus-visible{outline:2px solid #222;outline-offset:2px}button.pale:focus-visible{outline-color:#ccc}</style>
<div><button>Focus</button><button class="pale">Focus</button></div>
<svg width="200" height="100" style="display:block"><path d="M20 20 H140" fill="none" stroke="var(--hm-c2)" stroke-width="2"/></svg>
<svg width="200" height="100" style="display:block"><path d="M20 10 V80" fill="none" stroke="var(--hm-c3)" stroke-width="2"/></svg>
<svg width="200" height="60" style="display:block"><rect x="10" y="10" width="40" height="30" fill="var(--hm-c1)" opacity="0.8"/><rect x="80" y="10" width="40" height="30" fill="var(--hm-c1)" opacity="0.5"/></svg>
<svg width="200" height="40" style="display:block"><circle cx="20" cy="20" r="10" fill="var(--hm-c4)" fill-opacity="0.7" stroke="var(--hm-c4)"/><circle cx="60" cy="20" r="10" fill="var(--hm-c5)" fill-opacity="0.7" stroke="#fff"/><circle cx="100" cy="20" r="10" fill="var(--hm-c6)" fill-opacity="0.7" stroke="rgba(6,132,139,.4)"/><rect x="130" y="10" width="20" height="20" fill="#d9e6f2" stroke="var(--hm-c7)"/></svg>`,
      );
      await page.addScriptTag({ content: script });
      const { findings } = await scan(page);
      expect(findings.filter((f) => f.text === "series colour c2 #cccccc")).toHaveLength(1);
      expect(findings.filter((f) => f.text === "series colour c3 #c8c8c8")).toHaveLength(1);
      const blue = findings.find((f) => f.text === "series colour c1 #5d7bdc");
      expect(blue?.measure).toBeLessThan(2);
      expect(findings.filter((f) => f.text.startsWith("series colour c4"))).toHaveLength(0);
      expect(findings.filter((f) => f.text === "series colour c5 #06848c")).toHaveLength(1);
      expect(findings.filter((f) => f.text === "series colour c6 #06848b")).toHaveLength(1);
      expect(findings.filter((f) => f.text.startsWith("series colour c7"))).toHaveLength(0);
      expect(
        findings.filter((f) => f.text === "focus ring on Focus").map((f) => f.measure),
      ).toHaveLength(1);
    } finally {
      await page.close();
    }
  });

  it("flags each kind of problem and passes the clean controls", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    try {
      await page.setContent(SAMPLES);
      await page.addScriptTag({ content: script });
      const { findings } = await scan(page);
      const got = findings.map((f) => `${f.rule}: ${f.text}`).sort();
      expect(
        findings
          .filter((f) => f.text === "ZZ")
          .map((f) => f.scope)
          .sort(),
      ).toEqual(["svg hm-card hm-map-card", "svg hm-card hm-map-card hm-map-tiles"]);
      expect(got).toEqual(
        [
          "collision: $1,204 / $988",
          "collision: Crossed",
          "collision: Straddle",
          "collision: €269 / €328",
          "contrast: Faint caption",
          "contrast: Near black on a currentColor ground",
          "contrast: focus ring on Pale ring",
          "contrast: series colour c2 #d4d4d8",
          "overflow: Cut off",
          "contrast: ZZ",
          "contrast: ZZ",
          "overflow: Out of frame",
          "overflow: Quarterly revenue by region",
          "small: Eleven pixel note",
          "small: Scaled to ten",
          "small: Squashed ten",
          "small: Ten pixel note",
        ].sort(),
      );
    } finally {
      await page.close();
    }
  });
});
