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
import type { Finding, Limits, Rule, TextItem } from "./visual-qa/inspect.js";

const LIMITS: Limits = { minSize: 11, clipSlack: 1, overlap: 1, labelGap: 2.5 };

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
] as const;
const THEMES = ["light", "dark"] as const;

const KNOWN: { page: RegExp; rule: Rule; text: RegExp; reason: string }[] = [
  {
    page: /^(gallery\/bar-horizontal-grouped|fixture\/crowded-grouped-bars)$/,
    rule: "collision",
    text: /^\S+ \/ \S+$/,
    reason:
      "the value labels of a grouped horizontal bar sit 10px apart, so their figures almost touch",
  },
  {
    page: /^gallery\/map-us-tiles-square$/,
    rule: "small",
    text: /^[A-Z]{2}$/,
    reason: "square tiles scale the state abbreviations below 11px when the map card is narrow",
  },
];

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
    (k) => k.page.test(target.name) && !found.some((f) => f.rule === k.rule && k.text.test(f.text)),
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

async function check(target: Target): Promise<Flag[]> {
  const found: Flag[] = [];
  for (const viewport of VIEWPORTS) {
    for (const theme of THEMES) {
      const page = await open(target, viewport, theme);
      try {
        const { items, findings } = await page.evaluate(
          (limits) => (globalThis as unknown as { hmQa: Qa }).hmQa.inspect(limits),
          LIMITS,
        );
        await page.evaluate(() => (globalThis as unknown as { hmQa: Qa }).hmQa.hideText());
        const blank = (await page.screenshot({ fullPage: true })).toString("base64");
        const low = await page.evaluate(
          ([all, png]) =>
            (globalThis as unknown as { hmQa: Qa }).hmQa.contrast(all as TextItem[], png as string),
          [items, blank] as const,
        );
        await page.evaluate(() => (globalThis as unknown as { hmQa: Qa }).hmQa.showText());
        const all = [...findings, ...low];
        if (all.length === 0) continue;
        const shot = (await page.screenshot({ fullPage: true })).toString("base64");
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
          const known = KNOWN.some(
            (k) => k.page.test(target.name) && k.rule === f.rule && k.text.test(f.text),
          );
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
  const tiles = flags
    .map(
      (f) =>
        '<figure class="' +
        (f.known ? "known" : "new") +
        '"><img src="' +
        f.crop +
        '"><figcaption><b>' +
        esc(f.rule) +
        "</b> " +
        esc(f.page) +
        " · " +
        f.viewport +
        " " +
        f.theme +
        "<br>" +
        esc(f.text) +
        "<br><i>" +
        esc(f.detail) +
        (f.known ? " (known)" : "") +
        "</i></figcaption></figure>",
    )
    .join("");
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(
    "<style>body{margin:16px;font:12px system-ui;background:#f4f4f5;display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start}figure{margin:0;padding:8px;background:#fff;border:2px solid #e5004c;max-width:380px}figure.known{border-color:#a1a1aa}img{display:block;max-width:360px;max-height:240px;object-fit:contain;object-position:left top;background:repeating-conic-gradient(#ddd 0 25%,#fff 0 50%) 0/12px 12px}figcaption{margin-top:6px;word-break:break-word}</style>" +
      tiles,
  );
  await page.screenshot({ path: path.join(OUT, "contact-sheet.png"), fullPage: true });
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
    for (const target of targets) found.push(...(await check(target)));
    expect(found.filter((f) => !f.known).map((f) => `${f.page} ${summary(f)}`)).toEqual([]);
  });
});

const SAMPLES = `<style>body{margin:20px;font:12px/16px sans-serif;color:#18181b;background:#fff}div{margin:8px 0}</style>
<div id="clip" style="width:60px;overflow:hidden;white-space:nowrap">Quarterly revenue by region</div>
<div id="ellipsis" style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Quarterly revenue by region</div>
<div id="small" style="font-size:10px">Ten pixel note</div>
<div id="eleven" style="font-size:11px">Eleven pixel note</div>
<div id="faint" style="color:#999">Faint caption</div>
<div id="passing" style="color:#767676">Passing caption</div>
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
</svg>`;

describe("the checker itself", () => {
  it("flags each kind of problem and passes the clean controls", async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    try {
      await page.setContent(SAMPLES);
      await page.addScriptTag({ content: script });
      const { items, findings } = await page.evaluate(
        (limits) => (globalThis as unknown as { hmQa: Qa }).hmQa.inspect(limits),
        { ...LIMITS, minSize: 11 },
      );
      await page.evaluate(() => (globalThis as unknown as { hmQa: Qa }).hmQa.hideText());
      const blank = (await page.screenshot({ fullPage: true })).toString("base64");
      const low = await page.evaluate(
        ([all, png]) =>
          (globalThis as unknown as { hmQa: Qa }).hmQa.contrast(all as TextItem[], png as string),
        [items, blank] as const,
      );
      const got = [...findings, ...low].map((f) => `${f.rule}: ${f.text}`).sort();
      expect(got).toEqual(
        [
          "collision: $1,204 / $988",
          "collision: Crossed",
          "collision: Straddle",
          "collision: €269 / €328",
          "contrast: Faint caption",
          "overflow: Cut off",
          "overflow: Quarterly revenue by region",
          "small: Ten pixel note",
        ].sort(),
      );
    } finally {
      await page.close();
    }
  });
});
