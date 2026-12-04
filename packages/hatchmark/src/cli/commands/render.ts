import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatThrough } from "@hatchmark/render/format.js";
import { renderDashboardPage } from "@hatchmark/render/index.js";
import { LAYOUTS } from "@hatchmark/render/spec/layout.js";
import { esc } from "@hatchmark/render/svg.js";
import type { Page as Tab } from "playwright-core";
import { projectColumns } from "../../compiler/index.js";
import { parseDaysKey } from "../../compiler/periods.js";
import { createReport, type Diagnostic, renderHuman } from "../../diagnostics/index.js";
import { usedGeographies } from "../../geo/index.js";
import { createDatabaseStore, nodeProjectHost } from "../../node/index.js";
import {
  type GeographyId,
  loadProject,
  pageHref,
  pageRoot,
  parseDiagnostics,
} from "../../spec/index.js";
import { installHeadlessShell, type LaunchedBrowser, launchBrowser } from "../browser.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT } from "../io.js";
import { usageError } from "../usage.js";
import {
  type BuildDeps,
  defaultDeps as buildDeps,
  bundledAssets,
  type Page,
  pageLook,
  readAsset,
  runAll,
  sourceNames,
} from "./build.js";
import { exitCodeFor } from "./check.js";

export const renderHelp: CommandHelp = {
  name: "render",
  summary:
    "Render a dashboard, or one block of it, to a PNG exactly as a browser shows the built page at a width and theme, or the whole dashboard to a PDF report.",
  usage:
    "hatchmark render <dashboard> [--block <id>] [--out <file.png|file.pdf>] [--width <px>] [--scale <n>] [--theme light|dark] [--paper letter|a4] [--landscape] [--page-pngs] [--filter <id>=<value>]... [--install-browser]",
  options: [
    {
      flag: "<dashboard>",
      description:
        "The dashboard name, its file name under dashboards/, or a report's, its file name under reports/ without .md.",
    },
    {
      flag: "--block <id>",
      description:
        "Render only this block's card, such as revenue_trend or line_2, instead of the whole page.",
    },
    {
      flag: "--out <file>",
      description:
        "Where to write the PNG, relative to --cwd. Defaults to <dashboard>.png, or <dashboard>.<block>.png with --block. A name ending in .pdf prints the whole dashboard as a PDF report instead.",
    },
    {
      flag: "--width <px>",
      description:
        "The browser window width in CSS pixels, from 320 to 3840 (default 1280). The page lays out for this width as it does in a browser.",
    },
    {
      flag: "--scale <n>",
      description:
        "PNG only: device pixels per CSS pixel, from 1 to 4 (default 2, sharp on high-density screens).",
    },
    {
      flag: "--theme <light|dark>",
      description: "The colour theme (default light). A PDF is always light.",
    },
    {
      flag: "--paper <letter|a4>",
      description: "PDF only: the paper size (default letter, or the report's pdf.paper).",
    },
    { flag: "--landscape", description: "PDF only: print the pages in landscape." },
    {
      flag: "--page-pngs",
      description:
        "PDF only: also save each printed page as <out>.page-<n>.png, to look at the pages without a PDF viewer.",
    },
    {
      flag: "--filter <id>=<value>",
      description:
        "Set a dashboard filter as the page URL does, such as --filter period=last_90_days, --filter grain=month or --filter segments=enterprise. Repeat for several filters.",
    },
    {
      flag: "--install-browser",
      description:
        "When no Chrome, Edge or Chromium headless shell is found, download the Chromium headless shell once into Playwright's browser cache.",
    },
  ],
  example: {
    command: "hatchmark render sales --block revenue_trend --theme dark --json",
    description:
      'Writes sales.revenue_trend.png and prints {"format_version":"1","ok":true,"path":"sales.revenue_trend.png",...}.',
  },
};

export interface RenderFlags {
  block?: string;
  out?: string;
  width?: string;
  scale?: string;
  theme?: string;
  filters: string[];
  installBrowser: boolean;
  paper?: string;
  landscape?: boolean;
  pagePngs?: boolean;
}

export interface RenderDeps extends BuildDeps {
  launchBrowser: typeof launchBrowser;
  installHeadlessShell: typeof installHeadlessShell;
}

const defaultDeps: RenderDeps = { ...buildDeps, launchBrowser, installHeadlessShell };

const ORIGIN = "http://hatchmark.localhost";
const VIEWPORT_HEIGHT = 800;
const READY_MS = 30_000;
const HELP = "run hatchmark render --help";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".pdf": "application/pdf",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function numberFlag(
  flag: string,
  raw: string | undefined,
  range: { fallback: number; min: number; max: number; integer: boolean },
): number | CommandResult {
  if (raw === undefined) return range.fallback;
  const value = Number(raw);
  const help = `pass a value from ${range.min} to ${range.max}`;
  if (raw.trim() === "" || !Number.isFinite(value) || (range.integer && !Number.isInteger(value))) {
    return usageError(
      "HM0002",
      `--${flag} must be ${range.integer ? "a whole number" : "a number"}`,
      { input: raw, help },
    );
  }
  if (value < range.min || value > range.max) {
    return usageError("HM0002", `--${flag} ${raw} is outside ${range.min} to ${range.max}`, {
      input: raw,
      help,
    });
  }
  return value;
}

function filterValueError(page: Page, id: string, value: string): CommandResult | undefined {
  const { data, periods } = page;
  const reject = (allowed: string[], help?: string) =>
    usageError("HM0002", `--filter ${id}=${value} is not a value the ${id} filter accepts`, {
      expected: allowed,
      input: value,
      ...(help ? { help } : {}),
    });
  if (data.grainFilter?.id === id) {
    const keys = data.grainFilter.options.map((o) => o.key);
    return keys.includes(value) ? undefined : reject(keys);
  }
  if (data.segmentFilter?.id === id) {
    const names = data.segmentFilter.options.map((o) => o.name);
    const chosen = value === "" ? [] : value.split(",");
    const valid = chosen.every((n) => names.includes(n)) && new Set(chosen).size === chosen.length;
    return valid
      ? undefined
      : reject(names, "pass segment names separated by commas, or an empty value for all rows");
  }
  const select = page.segments?.selects?.find((s) => s.id === id);
  if (select !== undefined) {
    const keys = select.options.map((o) => o.key);
    return keys.includes(value) || (value === "" && select.listed !== true)
      ? undefined
      : reject(keys, select.listed === true ? undefined : "or pass an empty value for all rows");
  }
  const presets = Object.keys(periods?.presets ?? {});
  if (presets.includes(value)) return undefined;
  const span = periods?.custom?.span;
  const days = parseDaysKey(value);
  if (span && days && days.start >= span.start && days.end <= span.end) return undefined;
  return reject(
    presets,
    span
      ? `pass a preset, or a custom range <first>..<last> of days from ${span.start} to the day before ${span.end}`
      : "pass one of the presets",
  );
}

function pngSize(png: Uint8Array): { width: number; height: number } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export async function render(
  ctx: CommandContext,
  positionals: string[],
  flags: RenderFlags,
  deps: RenderDeps = defaultDeps,
): Promise<CommandResult> {
  const [name, extra] = positionals;
  if (name === undefined) {
    return usageError("HM0003", "render needs the name of a dashboard or report", { help: HELP });
  }
  if (extra !== undefined) {
    return usageError("HM0002", `unexpected argument "${extra}"`, { help: HELP });
  }
  const width = numberFlag("width", flags.width, {
    fallback: 1280,
    min: 320,
    max: 3840,
    integer: true,
  });
  if (typeof width !== "number") return width;
  const scale = numberFlag("scale", flags.scale, { fallback: 2, min: 1, max: 4, integer: false });
  if (typeof scale !== "number") return scale;
  const theme = flags.theme ?? "light";
  if (theme !== "light" && theme !== "dark") {
    return usageError("HM0002", `unknown --theme "${theme}"`, {
      expected: ["light", "dark"],
      input: theme,
    });
  }
  const pdf = flags.out !== undefined && path.extname(flags.out).toLowerCase() === ".pdf";
  const paperFlag = flags.paper ?? "letter";
  if (pdf) {
    const pngOnly = (
      [
        ["--block", flags.block],
        ["--width", flags.width],
        ["--scale", flags.scale],
        ["--theme dark", flags.theme === "dark" ? flags.theme : undefined],
      ] as const
    ).find(([, value]) => value !== undefined);
    if (pngOnly) {
      return usageError(
        "HM0002",
        `${pngOnly[0]} applies to PNG output, and ${flags.out} is a PDF`,
        {
          help: "a PDF prints the whole dashboard in the light theme at the paper's width; drop the option, or pass an --out ending in .png",
        },
      );
    }
    if (!Object.hasOwn(PAPERS, paperFlag)) {
      return usageError("HM0002", `unknown --paper "${paperFlag}"`, {
        expected: Object.keys(PAPERS),
        input: paperFlag,
      });
    }
  } else {
    const pdfOnly = (
      [
        ["--paper", flags.paper],
        ["--landscape", flags.landscape === true ? "" : undefined],
        ["--page-pngs", flags.pagePngs === true ? "" : undefined],
      ] as const
    ).find(([, value]) => value !== undefined);
    if (pdfOnly) {
      return usageError("HM0002", `${pdfOnly[0]} applies to PDF output only`, {
        help: `pass an --out ending in .pdf, such as --out ${name}.pdf`,
      });
    }
  }
  const filters = new Map<string, string>();
  for (const raw of flags.filters) {
    const at = raw.indexOf("=");
    if (at <= 0) {
      return usageError("HM0002", `--filter "${raw}" is not <id>=<value>`, {
        help: "pass the filter id and its value, such as --filter period=last_90_days",
      });
    }
    const id = raw.slice(0, at);
    if (filters.has(id)) {
      return usageError("HM0002", `--filter ${id} is given more than once`, { help: HELP });
    }
    filters.set(id, raw.slice(at + 1));
  }

  const databases = createDatabaseStore({ root: ctx.root, env: ctx.io.env });
  const { project, diagnostics: loaded } = await loadProject(
    nodeProjectHost(ctx.root, ctx.io.env, databases),
  );
  if (project === undefined || project.config.spec === undefined) {
    await databases.close();
    const report = createReport([
      ...loaded,
      ...(project === undefined ? [] : parseDiagnostics(project)),
    ]);
    return { exitCode: EXIT.usage, json: report, human: renderHuman(report, { color: ctx.color }) };
  }
  if (!project.dashboards.has(name)) {
    await databases.close();
    return usageError("HM0002", `no dashboard or report named "${name}"`, {
      expected: [...project.dashboards.keys()].sort(),
      input: name,
    });
  }
  const config = project.config.spec;
  databases.project(projectColumns(project));
  const { pages, diagnostics } = await runAll(
    ctx.root,
    project,
    config,
    deps,
    true,
    loaded,
    databases,
    name,
  );
  const page = pages[0];
  if (page === undefined || diagnostics.some((d) => d.severity === "error")) {
    const report = createReport(diagnostics);
    return {
      exitCode: exitCodeFor(report.diagnostics, false),
      json: report,
      human: renderHuman(report, { color: ctx.color }),
    };
  }

  const filterIds = [
    page.data.periodFilter?.id,
    page.data.grainFilter?.id,
    page.data.segmentFilter?.id,
    ...(page.data.selectFilters ?? []).map((f) => f.id),
  ].filter((id) => id !== undefined);
  for (const [id, value] of filters) {
    if (!filterIds.includes(id)) {
      return usageError(
        "HM0002",
        filterIds.length === 0
          ? `dashboard "${name}" has no filters, so --filter ${id} has nothing to set`
          : `dashboard "${name}" has no filter "${id}"`,
        { expected: filterIds, input: id },
      );
    }
    const invalid = filterValueError(page, id, value);
    if (invalid) return invalid;
  }
  const blockIds = page.data.blocks.map((b) => b.id);
  if (flags.block !== undefined && !blockIds.includes(flags.block)) {
    return usageError("HM0002", `dashboard "${name}" has no block "${flags.block}"`, {
      expected: blockIds,
      input: flags.block,
    });
  }

  const redrawn =
    page.periods === undefined && page.segments === undefined
      ? []
      : (Object.keys(usedGeographies(page.data.blocks)) as GeographyId[]);
  const look = pageLook(project);
  const assets = await bundledAssets(
    page.periods !== undefined || page.segments !== undefined,
    redrawn,
    false,
  );
  const files = new Map<string, Uint8Array | string>(assets.files);
  files.set(
    `${name}/index.html`,
    renderDashboardPage(page.data, {
      assets: assets.assetsFrom(pageRoot(name)),
      ...look,
      sources: sourceNames(config),
      geographies: usedGeographies(page.data.blocks),
      ...(page.periods ? { periods: page.periods } : {}),
      ...(page.segments ? { segments: page.segments } : {}),
    }),
  );

  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-render-"));
  const url = `${ORIGIN}/${pageHref(name)}?${new URLSearchParams([["theme", pdf ? "light" : theme], ...filters])}`;
  const printing = project.dashboards.get(name)?.report?.pdf;
  const paper = (flags.paper ?? printing?.paper ?? "letter") as Paper;
  const landscape = flags.landscape === true || printing?.landscape === true;
  const geometry = printGeometry(PAPERS[paper], landscape);
  const contextOptions = pdf
    ? {
        viewport: { width: geometry.viewport, height: VIEWPORT_HEIGHT },
        deviceScaleFactor: 1,
        colorScheme: "light" as const,
      }
    : {
        viewport: { width, height: VIEWPORT_HEIGHT },
        deviceScaleFactor: scale,
        colorScheme: theme as "light" | "dark",
      };
  const launched = await (async () => {
    let launch = await deps.launchBrowser(ctx.io.env, dir, contextOptions);
    if (!launch.ok && launch.installable && flags.installBrowser) {
      ctx.io.stderr("Downloading the Chromium headless shell for hatchmark render, once\n");
      try {
        await deps.installHeadlessShell((text) => ctx.io.stderr(text), dir);
      } catch (error) {
        return browserError(error instanceof Error ? error.message : String(error), false);
      }
      launch = await deps.launchBrowser(ctx.io.env, dir, contextOptions);
    }
    if (!launch.ok) return browserError(launch.reason, launch.installable);
    return launch.launched;
  })();
  if ("exitCode" in launched) {
    await rm(dir, { recursive: true, force: true });
    return launched;
  }
  const defaultOut = flags.block === undefined ? `${name}.png` : `${name}.${flags.block}.png`;
  const target = path.resolve(ctx.root, flags.out ?? defaultOut);
  const shownPath = (file: string) => {
    const relative = path.relative(ctx.root, file);
    return relative.startsWith("..") ? file : relative.split(path.sep).join("/");
  };
  const shown = shownPath(target);
  const report = (extra: Diagnostic[]) => createReport([...diagnostics, ...extra]);
  const warningsOf = (r: ReturnType<typeof createReport>) =>
    r.warning_count > 0 ? `${renderHuman(r, { color: ctx.color })}\n` : "";

  if (pdf) {
    const dashboardFile = project.dashboards.get(name)?.file;
    const printed = await withPage(launched, files, url, async (tab) => {
      const fit = await fitForPrint(tab, geometry);
      const bytes = await tab.pdf({
        width: `${geometry.sheet.width}px`,
        height: `${geometry.sheet.height}px`,
        scale: geometry.scale,
        margin: geometry.margin,
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: "<span></span>",
        footerTemplate: footerTemplate(page.data.title, formatThrough(page.data), geometry.edge),
        tagged: true,
        outline: false,
      });
      const document = pinDates(bytes, page.data.asOf);
      const pictures =
        flags.pagePngs === true ? await pagePictures(tab, files, document, PAGE_PNG_SCALE) : [];
      return { document, pictures, fit };
    }).finally(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, printed.document);
    const stem = target.slice(0, -path.extname(target).length);
    const pagePaths: string[] = [];
    for (const [i, png] of printed.pictures.entries()) {
      const file = `${stem}.page-${i + 1}.png`;
      await writeFile(file, png);
      pagePaths.push(shownPath(file));
    }
    const result = report(printDiagnostics(printed.fit, dashboardFile, landscape));
    const pageCount = pdfPageCount(printed.document);
    const json = {
      ...result,
      path: shown,
      dashboard: name,
      paper,
      landscape,
      filters: Object.fromEntries(filters),
      page_count: pageCount,
      shrunk_tables: printed.fit.tables.map(({ block, zoom }) => ({ block, scale: zoom })),
      ...(flags.pagePngs === true ? { page_pngs: pagePaths } : {}),
      browser: { source: launched.source, version: printed.version },
    };
    const orientation = landscape ? "landscape" : "portrait";
    const human =
      ctx.quiet && result.warning_count === 0
        ? ""
        : `${warningsOf(result)}Printed ${name} on ${PAPERS[paper].label} ${orientation} into ${shown} (${pageCount} ${pageCount === 1 ? "page" : "pages"})${pagePaths.length > 0 ? `, with page pictures ${pagePaths[0]} to ${pagePaths.at(-1)}` : ""}`;
    return { exitCode: EXIT.ok, json, human };
  }

  const kpis = page.data.blocks.filter((b) => b.type === "kpi").map((b) => b.id);
  const texts = page.data.blocks.filter((b) => b.type === "text").map((b) => b.id);
  const block = flags.block;
  const selector =
    block === undefined
      ? undefined
      : kpis.includes(block)
        ? { css: ".hm-kpi", nth: kpis.indexOf(block) }
        : texts.includes(block)
          ? { css: "section.hm-text", nth: texts.indexOf(block) }
          : { css: `section[aria-labelledby=${JSON.stringify(`hm-${block}-t`)}]`, nth: 0 };
  const shot = await withPage(launched, files, url, (tab) => screenshot(tab, selector)).finally(
    () => rm(dir, { recursive: true, force: true }),
  );
  if (shot.png === undefined) {
    return usageError(
      "HM0002",
      `block "${block}" of dashboard "${name}" draws nothing on the page`,
      {
        input: block ?? "",
        help: "give the block something to show, or render the whole dashboard without --block",
      },
    );
  }
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, shot.png);
  const pixels = pngSize(shot.png);
  const result = report([]);
  const json = {
    ...result,
    path: shown,
    dashboard: name,
    ...(flags.block === undefined ? {} : { block: flags.block }),
    width,
    scale,
    theme,
    filters: Object.fromEntries(filters),
    pixel_width: pixels.width,
    pixel_height: pixels.height,
    browser: { source: launched.source, version: shot.version },
  };
  const subject = flags.block === undefined ? name : `${name} ${flags.block}`;
  const human =
    ctx.quiet && result.warning_count === 0
      ? ""
      : `${warningsOf(result)}Rendered ${subject} at ${width} px, ${scale}x, ${theme} into ${shown} (${pixels.width}x${pixels.height} px)`;
  return { exitCode: EXIT.ok, json, human };
}

export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`the page did not finish drawing within ${ms / 1000} s`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function browserError(reason: string, installable: boolean): CommandResult {
  return {
    ...usageError("HM0011", `render needs a Chromium-based browser, and ${reason}`, {
      help: installable
        ? "rerun with --install-browser to download the Chromium headless shell once, install Chrome, or set HATCHMARK_BROWSER to a Chrome or Chromium executable"
        : "set HATCHMARK_BROWSER to a Chrome or Chromium executable, or unset it to use an installed Chrome",
    }),
    exitCode: EXIT.environment,
  };
}

async function withPage<T>(
  launched: LaunchedBrowser,
  files: Map<string, Uint8Array | string>,
  url: string,
  work: (page: Tab) => Promise<T>,
): Promise<T & { version: string }> {
  const { context } = launched;
  try {
    await context.route("**/*", (route) => {
      const requested = new URL(route.request().url());
      const file = decodeURIComponent(requested.pathname.slice(1));
      const body =
        requested.origin === ORIGIN
          ? files.get(file === "" || file.endsWith("/") ? `${file}index.html` : file)
          : undefined;
      if (body === undefined) return route.fulfill({ status: 404, body: "" });
      const ext = path.extname(file === "" || file.endsWith("/") ? "index.html" : file);
      return route.fulfill({
        status: 200,
        contentType: CONTENT_TYPES[ext] ?? "application/octet-stream",
        body: typeof body === "string" ? body : Buffer.from(body),
      });
    });
    const page = context.pages()[0] ?? (await context.newPage());
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(READY_MS);
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(
      '!document.querySelector("main")?.hasAttribute("aria-busy") && document.fonts.status === "loaded"',
    );
    await nextFrames(page);
    if (errors.length > 0) throw new Error(`the page failed while rendering: ${errors[0]}`);
    const agent = String(await page.evaluate("navigator.userAgent"));
    const version = /Chrome\/([\d.]+)/.exec(agent)?.[1] ?? agent;
    return { ...(await work(page)), version };
  } finally {
    await context.close();
  }
}

function nextFrames(page: Tab): Promise<unknown> {
  return within(
    page.evaluate(
      "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
    ),
    READY_MS,
  );
}

async function screenshot(
  page: Tab,
  selector: { css: string; nth: number } | undefined,
): Promise<{ png?: Uint8Array }> {
  const shot = { type: "png", animations: "disabled", caret: "hide" } as const;
  if (selector === undefined) return { png: await page.screenshot({ ...shot, fullPage: true }) };
  const element = page.locator(selector.css).nth(selector.nth);
  if ((await element.count()) === 0) {
    throw new Error(`no element on the rendered page matches ${selector.css}`);
  }
  const box = await element.boundingBox();
  if (box === null || box.width < 1 || box.height < 1) return {};
  return { png: await element.screenshot(shot) };
}

type Paper = keyof typeof PAPERS;

const PAPERS = {
  letter: { label: "Letter", width: 816, height: 1056 },
  a4: { label: "A4", width: 793.701, height: 1122.52 },
};

const MARGIN = { side: 48, top: 48, bottom: 72 };
const MIN_TABLE_ZOOM = 0.8;
const PAGE_PNG_SCALE = 2;
const CUT_NOTE = "The dashboard shows the whole table.";

export interface PrintGeometry {
  sheet: { width: number; height: number };
  scale: number;
  viewport: number;
  edge: number;
  pageHeight: number;
  margin: { top: string; bottom: string; left: string; right: string };
}

export function printGeometry(
  paper: { width: number; height: number },
  landscape: boolean,
): PrintGeometry {
  const sheet = landscape
    ? { width: paper.height, height: paper.width }
    : { width: paper.width, height: paper.height };
  const layout = LAYOUTS[landscape ? 2 : 3];
  const scale = Math.min(1, (sheet.width - 2 * MARGIN.side) / layout.content);
  const side = (sheet.width - scale * layout.min) / 2;
  return {
    sheet,
    scale,
    viewport: layout.min,
    edge: side + scale * layout.page,
    pageHeight: (sheet.height - MARGIN.top - MARGIN.bottom) / scale,
    margin: {
      top: `${MARGIN.top}px`,
      bottom: `${MARGIN.bottom}px`,
      left: `${side}px`,
      right: `${side}px`,
    },
  };
}

interface PrintFit {
  tables: { block: string; zoom: number; omitted: string[] }[];
  tall: { block: string; height: number }[];
}

const FIT_SCRIPT = `((pageHeight, minZoom, note) => {
  const idOf = (el) => (el.getAttribute("aria-labelledby") ?? "").replace(/^hm-/, "").replace(/-[tg]$/, "");
  const tables = [];
  for (const wrap of document.querySelectorAll(".hm-table-wrap")) {
    const table = wrap.querySelector("table");
    if (!table || wrap.scrollWidth <= wrap.clientWidth + 1) continue;
    const room = wrap.getBoundingClientRect();
    const need = table.getBoundingClientRect().width;
    let zoom = Math.max(minZoom, Math.floor((room.width / need) * 1000) / 1000);
    table.style.zoom = String(zoom);
    while (zoom > minZoom && table.getBoundingClientRect().width > room.width + 1) {
      zoom = Math.max(minZoom, Math.round((zoom - 0.005) * 1000) / 1000);
      table.style.zoom = String(zoom);
    }
    const right = room.right + 1;
    const cells = [...table.rows].flatMap((row) => [...row.cells]);
    const cut = cells.filter((cell) => cell.getBoundingClientRect().right > right);
    const heads = table.tHead?.rows[table.tHead.rows.length - 1]?.cells ?? [];
    const omitted = [...heads].filter((cell) => cut.includes(cell)).map((cell) => (cell.querySelector(".hm-sort") ?? cell).textContent.trim());
    for (const cell of cut) cell.style.display = "none";
    if (omitted.length > 0) {
      const p = document.createElement("p");
      p.className = "hm-table-note";
      p.textContent = "Left out to fit the page: " + omitted.join(", ") + ". " + note;
      wrap.after(p);
    }
    tables.push({ block: idOf(wrap), zoom, omitted });
  }
  const tall = [];
  const kept = ".hm-group-card, .hm-card:not(.hm-group-card *), .hm-strip:not(.hm-group-card *)";
  for (const item of document.querySelectorAll(kept)) {
    const height = item.getBoundingClientRect().height;
    if (height <= pageHeight) continue;
    if (!item.matches(".hm-group-card") && item.querySelector(".hm-table-wrap")) {
      item.style.breakInside = "auto";
      continue;
    }
    const labelled = item.querySelector("[aria-labelledby]") ?? item;
    tall.push({ block: labelled ? idOf(labelled) : "", height: Math.round(height) });
  }
  for (const wrap of document.querySelectorAll(".hm-table-wrap")) {
    const table = wrap.querySelector("table");
    const body = table?.tBodies[table.tBodies.length - 1];
    const notes = [];
    for (let next = wrap.nextElementSibling; next?.matches(".hm-table-note"); next = next.nextElementSibling) notes.push(next);
    if (!body || body.rows.length === 0 || notes.length === 0) continue;
    const columns = Math.max(...[...table.rows].map((row) => [...row.cells].reduce((n, cell) => n + cell.colSpan, 0)));
    const zoom = Number(table.style.zoom || 1);
    for (const row of [...(table.tFoot?.rows ?? [])]) {
      for (const cell of row.cells) {
        const style = getComputedStyle(cell);
        for (const name of ["font-weight", "border-top", "box-shadow", "background-color"]) {
          cell.style.setProperty(name, style.getPropertyValue(name));
        }
      }
      row.style.breakBefore = "avoid";
      body.append(row);
    }
    for (const note of notes) {
      const style = getComputedStyle(note);
      const gap = parseFloat(getComputedStyle(note.parentElement).rowGap) || 0;
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = columns;
      cell.style.cssText = "border:0;box-shadow:none;background:none;text-align:left;white-space:normal;padding:" + (gap + parseFloat(style.marginTop)) / zoom + "px 0 0;zoom:" + 1 / zoom;
      note.style.cssText = "margin:0;font:" + style.font + ";color:" + style.color;
      row.style.breakBefore = "avoid";
      cell.append(note);
      row.append(cell);
      body.append(row);
    }
    const card = wrap.closest(".hm-card");
    const last = body.rows[body.rows.length - 1];
    if (card?.style.breakInside !== "auto" || !last) continue;
    const frame = getComputedStyle(card);
    const tail = parseFloat(frame.paddingBottom);
    const edge = parseFloat(frame.borderBottomWidth);
    if (tail + edge <= 0) continue;
    for (const cell of last.cells) {
      const scale = zoom * Number(cell.style.zoom || 1);
      cell.style.paddingBottom = parseFloat(getComputedStyle(cell).paddingBottom) + tail / scale + "px";
    }
    card.style.paddingBottom = "0";
    card.style.borderBottomWidth = "0";
    card.style.boxShadow = ["0 " + edge + "px 0 " + frame.borderBottomColor, frame.boxShadow].filter((s) => s !== "none").join(",");
  }
  return { tables, tall };
})`;

async function fitForPrint(page: Tab, geometry: PrintGeometry): Promise<PrintFit> {
  await page.emulateMedia({ media: "print" });
  await nextFrames(page);
  const args = [geometry.pageHeight, MIN_TABLE_ZOOM, CUT_NOTE].map((a) => JSON.stringify(a));
  return (await page.evaluate(`${FIT_SCRIPT}(${args.join(",")})`)) as PrintFit;
}

function printDiagnostics(
  fit: PrintFit,
  file: string | undefined,
  landscape: boolean,
): Diagnostic[] {
  const at = file === undefined ? {} : { file };
  return [
    ...fit.tables
      .filter((t) => t.omitted.length > 0)
      .map(
        (t): Diagnostic => ({
          code: "HM5060",
          severity: "warning",
          message: `table ${t.block} is wider than the printed page, so it leaves out ${t.omitted.map((c) => `"${c}"`).join(", ")}`,
          ...at,
          help: landscape
            ? "show fewer columns or metrics in the table"
            : "print with --landscape, or show fewer columns or metrics in the table",
          docs: "hatchmark explain HM5060",
        }),
      ),
    ...fit.tall.map(
      (t): Diagnostic => ({
        code: "HM5061",
        severity: "warning",
        message: `block ${t.block} is taller than a printed page, so it is split across pages`,
        ...at,
        help: "give the block a smaller height, such as height: compact",
        docs: "hatchmark explain HM5061",
      }),
    ),
  ];
}

function footerTemplate(title: string, through: string | undefined, edge: number): string {
  return `<div style="box-sizing:border-box;width:100%;padding:0 ${edge}px;display:flex;justify-content:space-between;align-items:flex-end;gap:16px;font-family:Helvetica,Arial,sans-serif;-webkit-print-color-adjust:exact,Arial,sans-serif;font-size:8px;line-height:12px;color:#6e6e73"><span style="min-width:0">${esc(title)}${through === undefined ? "" : ` \u00B7 Data through ${esc(through)}`}</span><span style="flex:none;white-space:nowrap"><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`;
}

/**
 * Chromium stamps the print time into the PDF's CreationDate and ModDate, so the same page would
 * print different bytes every run. Both become midnight UTC of the data's as-of date, or of
 * 1970-01-01 for a page that reads no data, written in place at the same length so the
 * cross-reference offsets stay valid.
 */
export function pinDates(pdf: Uint8Array, asOf = "1970-01-01"): Uint8Array {
  const text = Buffer.from(pdf).toString("latin1");
  const stamp = `D:${asOf.replaceAll("-", "")}000000+00'00'`;
  const pinned = text.replace(
    /(\/(?:CreationDate|ModDate) ?\()(D:[^)]*)\)/g,
    (whole, key: string, date: string) =>
      date.length === stamp.length ? `${key}${stamp})` : whole,
  );
  return new Uint8Array(Buffer.from(pinned, "latin1"));
}

export function pdfPageCount(pdf: Uint8Array): number {
  return (
    Buffer.from(pdf)
      .toString("latin1")
      .match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0
  );
}

const VIEWER = `<!doctype html><meta charset="utf-8"><script type="module">
import * as pdfjs from "./pdf.min.mjs";
pdfjs.GlobalWorkerOptions.workerSrc = "./pdf.worker.min.mjs";
const doc = await pdfjs.getDocument({ url: "./document.pdf" }).promise;
window.hmPdf = {
  count: doc.numPages,
  async draw(n, scale) {
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    await page.render({ canvas, viewport }).promise;
    return canvas.toDataURL("image/png");
  },
};
</script>`;

async function pagePictures(
  page: Tab,
  files: Map<string, Uint8Array | string>,
  pdf: Uint8Array,
  scale: number,
): Promise<Uint8Array[]> {
  files.set("_pdf/index.html", VIEWER);
  files.set("_pdf/document.pdf", pdf);
  for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
    files.set(`_pdf/${file}`, await readAsset(`runtime/pdfjs/${file}`));
  }
  await page.emulateMedia({ media: "screen" });
  await page.goto(`${ORIGIN}/_pdf/`, { waitUntil: "load" });
  await page.waitForFunction("window.hmPdf !== undefined");
  const count = Number(await page.evaluate("window.hmPdf.count"));
  const pictures: Uint8Array[] = [];
  for (let n = 1; n <= count; n++) {
    const url = String(await page.evaluate(`window.hmPdf.draw(${n}, ${(96 / 72) * scale})`));
    pictures.push(new Uint8Array(Buffer.from(url.slice(url.indexOf(",") + 1), "base64")));
  }
  return pictures;
}
