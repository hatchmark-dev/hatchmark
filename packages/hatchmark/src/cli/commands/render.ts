import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectColumns } from "../../compiler/index.js";
import { parseDaysKey } from "../../compiler/periods.js";
import { createReport, renderHuman } from "../../diagnostics/index.js";
import { usedGeographies } from "../../geo/index.js";
import { createDatabaseStore, nodeProjectHost } from "../../node/index.js";
import { renderDashboardPage } from "../../render/index.js";
import { type GeographyId, loadProject, parseDiagnostics } from "../../spec/index.js";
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
  runAll,
  sourceNames,
} from "./build.js";
import { exitCodeFor } from "./check.js";

export const renderHelp: CommandHelp = {
  name: "render",
  summary:
    "Render a dashboard, or one block of it, to a PNG exactly as a browser shows the built page at a width and theme.",
  usage:
    "hatchmark render <dashboard> [--block <id>] [--out <file>] [--width <px>] [--scale <n>] [--theme light|dark] [--filter <id>=<value>]... [--install-browser]",
  options: [
    { flag: "<dashboard>", description: "The dashboard name: its file name under dashboards/." },
    {
      flag: "--block <id>",
      description:
        "Render only this block's card, such as revenue_trend or line_2, instead of the whole page.",
    },
    {
      flag: "--out <file>",
      description:
        "Where to write the PNG, relative to --cwd. Defaults to <dashboard>.png, or <dashboard>.<block>.png with --block.",
    },
    {
      flag: "--width <px>",
      description:
        "The browser window width in CSS pixels, from 320 to 3840 (default 1280). The page lays out for this width as it does in a browser.",
    },
    {
      flag: "--scale <n>",
      description:
        "Device pixels per CSS pixel, from 1 to 4 (default 2, sharp on high-density screens).",
    },
    { flag: "--theme <light|dark>", description: "The colour theme (default light)." },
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
    return usageError("HM0003", "render needs the name of a dashboard", { help: HELP });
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
    return usageError("HM0002", `no dashboard named "${name}"`, {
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
  const assets = await bundledAssets(
    page.periods !== undefined || page.segments !== undefined,
    redrawn,
  );
  const files = new Map<string, Uint8Array | string>(assets.files);
  files.set(
    `${name}/index.html`,
    renderDashboardPage(page.data, {
      assets: assets.assetsFrom("../"),
      ...pageLook(project),
      sources: sourceNames(config),
      geographies: usedGeographies(page.data.blocks),
      ...(page.periods ? { periods: page.periods } : {}),
      ...(page.segments ? { segments: page.segments } : {}),
    }),
  );

  const kpis = page.data.blocks.filter((b) => b.type === "kpi").map((b) => b.id);
  const block = flags.block;
  const colorScheme: "light" | "dark" = theme;
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-render-"));
  const drawn = await (async () => {
    const contextOptions = {
      viewport: { width, height: VIEWPORT_HEIGHT },
      deviceScaleFactor: scale,
      colorScheme,
    };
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
    const shot = await screenshot(launch.launched, {
      files,
      url: `${ORIGIN}/${encodeURIComponent(name)}/?${new URLSearchParams([["theme", theme], ...filters])}`,
      ...(block === undefined
        ? {}
        : {
            selector: kpis.includes(block)
              ? { css: ".hm-kpi", nth: kpis.indexOf(block) }
              : { css: `section[aria-labelledby=${JSON.stringify(`hm-${block}-t`)}]`, nth: 0 },
          }),
    });
    return { ...shot, source: launch.launched.source };
  })().finally(() => rm(dir, { recursive: true, force: true }));
  if ("exitCode" in drawn) return drawn;
  const shot = drawn;
  const target = path.resolve(
    ctx.root,
    flags.out ?? (flags.block === undefined ? `${name}.png` : `${name}.${flags.block}.png`),
  );
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, shot.png);
  const relative = path.relative(ctx.root, target);
  const shown = relative.startsWith("..") ? target : relative.split(path.sep).join("/");
  const pixels = pngSize(shot.png);
  const report = createReport(diagnostics);
  const json = {
    ...report,
    path: shown,
    dashboard: name,
    ...(flags.block === undefined ? {} : { block: flags.block }),
    width,
    scale,
    theme,
    filters: Object.fromEntries(filters),
    pixel_width: pixels.width,
    pixel_height: pixels.height,
    browser: { source: shot.source, version: shot.version },
  };
  const warnings = report.warning_count > 0 ? `${renderHuman(report, { color: ctx.color })}\n` : "";
  const subject = flags.block === undefined ? name : `${name} ${flags.block}`;
  const human =
    ctx.quiet && report.warning_count === 0
      ? ""
      : `${warnings}Rendered ${subject} at ${width} px, ${scale}x, ${theme} into ${shown} (${pixels.width}x${pixels.height} px)`;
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

async function screenshot(
  launched: LaunchedBrowser,
  options: {
    files: Map<string, Uint8Array | string>;
    url: string;
    selector?: { css: string; nth: number };
  },
): Promise<{ png: Uint8Array; version: string }> {
  const { context } = launched;
  try {
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const file = decodeURIComponent(url.pathname.slice(1));
      const body =
        url.origin === ORIGIN
          ? options.files.get(file === "" || file.endsWith("/") ? `${file}index.html` : file)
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
    await page.goto(options.url, { waitUntil: "load" });
    await page.waitForFunction(
      '!document.querySelector("main.hm-grid")?.hasAttribute("aria-busy") && document.fonts.status === "loaded"',
    );
    await within(
      page.evaluate(
        "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
      ),
      READY_MS,
    );
    if (errors.length > 0) throw new Error(`the page failed while rendering: ${errors[0]}`);
    const agent = String(await page.evaluate("navigator.userAgent"));
    const version = /Chrome\/([\d.]+)/.exec(agent)?.[1] ?? agent;
    const shot = { type: "png", animations: "disabled", caret: "hide" } as const;
    if (options.selector === undefined) {
      return { png: await page.screenshot({ ...shot, fullPage: true }), version };
    }
    const element = page.locator(options.selector.css).nth(options.selector.nth);
    if ((await element.count()) === 0) {
      throw new Error(`no element on the rendered page matches ${options.selector.css}`);
    }
    return { png: await element.screenshot(shot), version };
  } finally {
    await context.close();
  }
}
