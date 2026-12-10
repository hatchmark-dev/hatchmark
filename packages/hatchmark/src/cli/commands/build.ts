import { createHash } from "node:crypto";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataThrough } from "@hatchmark/render/format.js";
import {
  dashboardCards,
  FONT_FILES,
  type GridItem,
  type PageAssets,
  pageLinks,
  renderDashboardPage,
  renderRootPage,
  scriptJson,
  type Theme,
  themeFor,
} from "@hatchmark/render/index.js";
import { zoomable } from "@hatchmark/render/zoom.js";
import {
  appliedFilters,
  blockReach,
  type CombineData,
  checkedOnce,
  type DashboardData,
  type DashboardExecutor,
  type DistinctSet,
  distinctChecks,
  matchReports,
  PAGE_BUDGET,
  type PeriodData,
  pageWeight,
  pendingDashboard,
  planDashboard,
  projectColumns,
  reusingResults,
  runCrossfilterStates,
  runCubeData,
  runDashboard,
  runPeriodData,
  runPeriodDataMany,
  runSegmentData,
  type SegmentData,
  splitPage,
  stateBindings,
  stateKey,
  symbolSizeDiagnostics,
  thresholdScaleDiagnostics,
  unusedPeriods,
} from "../../compiler/index.js";
import { createReport, type Diagnostic, renderHuman } from "../../diagnostics/index.js";
import { GEOGRAPHY_DATA, geographyScript, usedGeographies } from "../../geo/index.js";
import {
  type CacheStats,
  createCachedExecutor,
  createDatabaseStore,
  createDuckDbExecutor,
  type DatabaseStore,
  nodeProjectHost,
  type StagedSources,
  stateDir,
} from "../../node/index.js";
import { pageAnswers } from "../../query/page-answers.js";
import { apiFiles } from "../../serve/api-files.js";
import {
  checkReferences,
  type FaviconFile,
  type GeographyId,
  isFileSource,
  loadProject,
  metricDeps,
  type NavGroup,
  type Project,
  type ProjectConfig,
  pageRoot,
  parseDiagnostics,
  projectNav,
} from "../../spec/index.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT } from "../io.js";
import { packageRoot } from "../package-root.js";
import { usageError } from "../usage.js";
import { exitCodeFor } from "./check.js";

export const buildHelp: CommandHelp = {
  name: "build",
  summary:
    "Build every dashboard into static HTML: check, run the queries, render, write the output directory.",
  usage: "hatchmark build [--out <dir>] [--no-cache]",
  options: [
    {
      flag: "--out <dir>",
      description:
        "Write here instead of outDir from hatchmark.yaml, relative to --cwd. Only files an earlier build wrote are replaced.",
    },
    {
      flag: "--no-cache",
      description:
        "Run every query instead of reusing results from .hatchmark/cache/, and write no cache entries. The output is the same either way.",
    },
  ],
  example: {
    command: "hatchmark build --json",
    description:
      'Writes dist/sales/index.html and dist/_hatchmark/, and prints {"format_version":"1","ok":true,"out_dir":"dist","pages":[...]}.',
  },
};

const ASSET_DIR = "_hatchmark";
const ELEMENTS = "hatchmark-elements.js";
const MANIFEST = `${ASSET_DIR}/manifest.json`;
const STATUS = `${ASSET_DIR}/status.json`;
const BLOCKS_DIR = "_blocks";
const SPLIT_MANIFEST = "split.json";
/** answers.json beside split.json after a build with --split: pageAnswers of every page. */
const PAGE_ANSWERS = "answers.json";

export interface BuildDeps {
  createExecutor(options: {
    root: string;
    config: ProjectConfig;
    databases?: DatabaseStore;
    state?: string;
    snapshot?: boolean;
    staged?: StagedSources;
  }): Promise<DashboardExecutor & { close(): Promise<void> }>;
  runDashboard: typeof runDashboard;
}

export const defaultDeps: BuildDeps = { createExecutor: createDuckDbExecutor, runDashboard };

export interface Page {
  data: DashboardData;
  periods?: PeriodData;
  segments?: SegmentData;
}

/**
 * split.json in the engine's state directory after a build with --split, outside the output
 * directory so publishing the site never serves it: every page's block files, in page order.
 */
export interface SplitManifest {
  format_version: "1";
  pages: {
    page: string;
    file: string;
    /**
     * Each block's file, then its pick files: a pick file holds the block's data while a category
     * of another block's column is picked. metrics: every metric whose numbers the file holds.
     */
    parts: { block: string; pick?: string; file: string; metrics: string[] }[];
  }[];
  /** Every metric of the project with the metrics it is built from (ratio operands, formula references, a per_entity metric's metric). */
  metrics: { name: string; uses: string[] }[];
}

function hashedName(file: string, content: Uint8Array): string {
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 10);
  const ext = path.extname(file);
  return `${file.slice(0, -ext.length)}.${hash}${ext}`;
}

export async function readAsset(relative: string): Promise<Uint8Array> {
  try {
    const root = await packageRoot(path.dirname(fileURLToPath(import.meta.url)));
    return await readFile(path.join(root, "assets", relative));
  } catch {
    throw new Error(
      `bundled asset ${relative} is missing from the hatchmark package; reinstall it, or run pnpm build in a source checkout`,
    );
  }
}

async function checkOutDir(
  root: string,
  outDir: string,
  writing: ReadonlySet<string>,
): Promise<{ previous: string[] } | { refused: string }> {
  const label = path.relative(root, outDir) || outDir;
  const relative = path.relative(await realLocation(outDir), await realLocation(root));
  if (relative === "" || !relative.startsWith("..")) {
    return {
      refused:
        "the output directory must not contain the project; choose a directory inside it, such as dist",
    };
  }
  const inside = path.relative(root, outDir);
  const steps =
    inside.startsWith("..") || path.isAbsolute(inside)
      ? [outDir]
      : inside.split(path.sep).map((_, i, parts) => path.join(root, ...parts.slice(0, i + 1)));
  for (const at of steps) {
    const stat = await lstat(at).catch(() => undefined);
    if (stat === undefined) break;
    if (stat.isSymbolicLink()) {
      return {
        refused: `${path.relative(root, at) || at} is a symbolic link, and build never writes through one; choose a real directory for --out`,
      };
    }
  }
  const entries = await readdir(outDir).catch(() => undefined);
  if (entries === undefined || entries.length === 0) return { previous: [] };
  const linked = await unsafeTarget(outDir, MANIFEST);
  if (linked !== undefined) return { refused: `${label}/${linked}` };
  const manifest = await readFile(path.join(outDir, ...MANIFEST.split("/")), "utf8")
    .then((text) => JSON.parse(text) as { files?: unknown })
    .catch(() => undefined);
  const files = manifest?.files;
  if (!Array.isArray(files) || !files.every((f) => typeof f === "string" && isOwnPath(f))) {
    return {
      refused: `${label} is not empty and has no hatchmark build manifest (${MANIFEST}); empty it or choose another --out`,
    };
  }
  const previous = new Set<string>(files);
  for (const file of new Set([...previous, ...writing])) {
    const unsafe = await unsafeTarget(outDir, file);
    if (unsafe !== undefined) return { refused: `${label}/${unsafe}` };
    if (previous.has(file) || file === MANIFEST) continue;
    const exists = await lstat(path.join(outDir, ...file.split("/"))).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
    if (exists) {
      return {
        refused: `${label}/${file} exists but was not written by hatchmark build; move it or choose another --out`,
      };
    }
  }
  return { previous: [...previous] };
}

async function unsafeTarget(outDir: string, file: string): Promise<string | undefined> {
  const parts = file.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const shown = parts.slice(0, i).join("/");
    const stat = await lstat(path.join(outDir, ...parts.slice(0, i))).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (stat === undefined) return undefined;
    if (stat.isSymbolicLink()) {
      return `${shown} is a symbolic link, and build never follows one; remove the link or choose another --out`;
    }
    if (i < parts.length ? !stat.isDirectory() : !stat.isFile()) {
      return `${shown} is not the ${i < parts.length ? "directory" : "file"} hatchmark build wrote; move it or choose another --out`;
    }
  }
  return undefined;
}

async function openFresh(
  target: string,
): Promise<{ path: string; handle: FileHandle } | undefined> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const fresh = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      return { path: fresh, handle: await open(fresh, "wx") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return undefined;
}

async function realLocation(p: string): Promise<string> {
  const missing: string[] = [];
  for (let at = p; ; at = path.dirname(at)) {
    const real = await realpath(at).catch(() => undefined);
    if (real !== undefined) return path.join(real, ...missing);
    if (path.dirname(at) === at) return p;
    missing.unshift(path.basename(at));
  }
}

function isOwnPath(file: string): boolean {
  const normal = path.posix.normalize(file);
  return normal === file && !path.posix.isAbsolute(file) && !normal.startsWith("..");
}

export async function build(
  ctx: CommandContext,
  flags: { out?: string; cache?: boolean; freshness?: boolean; split?: boolean },
  deps: BuildDeps = defaultDeps,
): Promise<CommandResult> {
  const terminate = () => process.exit(143);
  process.once("SIGTERM", terminate);
  try {
    return await buildOnce(ctx, flags, deps);
  } finally {
    process.off("SIGTERM", terminate);
  }
}

async function buildOnce(
  ctx: CommandContext,
  flags: { out?: string; cache?: boolean; freshness?: boolean; split?: boolean },
  deps: BuildDeps,
): Promise<CommandResult> {
  const databases = createDatabaseStore({ root: ctx.root, env: ctx.io.env });
  const { project, diagnostics: loadDiagnostics } = await loadProject(
    nodeProjectHost(ctx.root, ctx.io.env, databases),
  );
  if (project === undefined || project.config.spec === undefined) {
    const report = createReport([
      ...loadDiagnostics,
      ...(project === undefined ? [] : parseDiagnostics(project)),
    ]);
    return { exitCode: EXIT.usage, json: report, human: renderHuman(report, { color: ctx.color }) };
  }
  const config = project.config.spec;
  databases.project(projectColumns(project));
  const outDir = path.resolve(ctx.root, flags.out ?? config.outDir);
  const pending = await checkOutDir(ctx.root, outDir, new Set());
  if ("refused" in pending) return usageError("HM0004", pending.refused);

  const { pages, diagnostics, distinct, cache } = await runAll(
    ctx.root,
    project,
    config,
    deps,
    flags.cache !== false,
    loadDiagnostics,
    databases,
  );
  if (diagnostics.some((d) => d.severity === "error")) {
    const report = createReport(diagnostics);
    return {
      exitCode: exitCodeFor(report.diagnostics, false),
      json: report,
      human: renderHuman(report, { color: ctx.color }),
    };
  }

  const redrawn = new Set(
    pages.flatMap((p) =>
      p.periods === undefined && p.segments === undefined
        ? []
        : Object.keys(usedGeographies(p.data.blocks)),
    ) as GeographyId[],
  );
  const look = pageLook(project);
  const assets = await bundledAssets(
    pages.some(
      (p) => p.periods !== undefined || p.segments !== undefined || p.data.blocks.some(zoomable),
    ),
    [...redrawn],
    flags.freshness === true,
  );
  const icons = faviconAssets(project);
  const files = new Map<string, Uint8Array | string>([...assets.files, ...icons.files]);
  const assetsFrom = (prefix: string) => ({
    ...assets.assetsFrom(prefix),
    ...icons.assetsFrom(prefix),
  });
  if (flags.freshness) {
    const mapped = pages.flatMap(
      (p) => Object.keys(usedGeographies(p.data.blocks)) as GeographyId[],
    );
    for (const [file, content] of await elementFiles(assetsFrom("").fonts, mapped))
      files.set(file, content);
  }
  const sources = sourceNames(config);
  const links = pageLinks(
    pages.map(({ data }) => {
      const spec = project.dashboards.get(data.name)?.spec;
      const plan = planDashboard(project, data.name).plan;
      return {
        name: data.name,
        spec:
          spec === undefined || plan === undefined
            ? spec
            : { filters: appliedFilters(spec.filters ?? [], plan) },
      };
    }),
  );
  const nav = siteNav(project);
  const manifest: SplitManifest = {
    format_version: "1",
    pages: [],
    metrics: [...project.metrics]
      .flatMap(([name, file]) =>
        file.spec ? [{ name, uses: [...new Set(metricDeps(file.spec))].sort() }] : [],
      )
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  };
  for (const page of pages) {
    const { data } = page;
    const split = flags.split ? splitPage(page, blockReach(project, data.name)) : undefined;
    const shown = split?.shell.page ?? page;
    const { periods, segments } = shown;
    const pageAssets = assetsFrom(pageRoot(data.name));
    const geographies = usedGeographies(data.blocks);
    const rendered = renderDashboardPage(split ? pendingDashboard(split) : shown.data, {
      assets: pageAssets,
      ...look,
      ...(links ? { pages: links } : {}),
      ...(pages.length > 1 ? { nav: { groups: nav.groups, current: data.name } } : {}),
      sources,
      ...(flags.freshness ? { status: `${pageRoot(data.name)}${STATUS}` } : {}),
      geographies,
      ...(split ? { whole: page } : {}),
      ...(periods ? { periods } : {}),
      ...(segments ? { segments } : {}),
    });
    let html = rendered;
    if (split !== undefined) {
      const parts = split.parts.map(({ block, pick, metrics, page: part }) => {
        const name = `${BLOCKS_DIR}/${pick === undefined ? block : `${block}@${pick}`}.json`;
        files.set(`${data.name}/${name}`, JSON.stringify(part));
        return { block, ...(pick === undefined ? {} : { pick }), name, metrics };
      });
      manifest.pages.push({
        page: data.name,
        file: `${data.name}/index.html`,
        parts: parts.map(({ name, ...part }) => ({ ...part, file: `${data.name}/${name}` })),
      });
      const own = {
        data: split.shell.page.data,
        order: split.shell.order,
        parts: parts.map(({ block, pick, name }) => ({
          block,
          ...(pick ? { pick } : {}),
          href: name,
        })),
        stubs: split.stubs,
        engine: pageAssets.periods,
        palette: look.theme.palette,
        geo: (Object.keys(geographies) as GeographyId[]).flatMap(
          (id) => pageAssets.geo?.[id] ?? [],
        ),
      };
      html = rendered.replace(
        "</body>",
        () => `<script type="application/json" data-hm-split>${scriptJson(own)}</script></body>`,
      );
    }
    files.set(`${data.name}/index.html`, html);
    const heavy = pageWeight(project, data.name, html, periods, segments);
    if (heavy) diagnostics.push(heavy);
  }
  if (nav.first !== undefined)
    files.set("index.html", renderRootPage(config.name ?? "", nav.first));
  if (flags.freshness && !flags.split)
    for (const [file, json] of apiFiles(project, pages)) files.set(file, json);

  const generation = flags.freshness ? stampGeneration(files) : undefined;
  const refused = await writeOutput(ctx.root, outDir, files);
  if (refused !== undefined) return refused;
  if (flags.split) {
    const state = stateDir(ctx.root, ctx.io.env);
    await mkdir(state, { recursive: true });
    await writeFile(path.join(state, SPLIT_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(path.join(state, PAGE_ANSWERS), JSON.stringify(pageAnswers(project, pages)));
  }

  const report = createReport(diagnostics);
  const maps = pages.flatMap(({ data: p }) => matchReports(p));
  const relative = path.relative(ctx.root, outDir);
  const outLabel = relative.startsWith("..") ? outDir : relative.split(path.sep).join("/") || ".";
  const written = pages.map(({ data: p }) => {
    const through = dataThrough(p);
    return {
      dashboard: p.name,
      path: `${outLabel}/${p.name}/index.html`,
      ...(through === undefined ? {} : { data_through: through.day }),
      blocks: blockDigests(p, look.theme),
    };
  });
  const json = {
    ...report,
    out_dir: outLabel,
    pages: written,
    ...(nav.first === undefined ? {} : { index: `${outLabel}/index.html` }),
    files: files.size,
    ...(generation !== undefined ? { build: generation } : {}),
    ...(cache !== undefined ? { cache } : {}),
    ...(maps.length > 0 ? { maps } : {}),
    ...(distinct.length > 0 ? { distinct_sets: distinctSets(distinct) } : {}),
  };
  const warnings = report.warning_count > 0 ? `${renderHuman(report, { color: ctx.color })}\n` : "";
  const human =
    ctx.quiet && report.warning_count === 0
      ? ""
      : `${warnings}Built ${pages.length} dashboard${pages.length === 1 ? "" : "s"} into ${outLabel}/\n${written.map((p) => `  ${p.path}`).join("\n")}${cache === undefined ? "" : `\n${cacheLine(cache)}`}`;
  return { exitCode: EXIT.ok, json, human };
}

/**
 * One entry per block with a digest of its card's markup as `hatchmark render --block` draws it
 * in the page's default state, laid out with its row and without the data its scripts carry, and
 * of the theme. Two builds whose digests
 * for a block match draw that card the same.
 */
export function blockDigests(
  data: DashboardData,
  theme: Theme,
): { id: string; type: string; digest: string }[] {
  const themed = JSON.stringify(theme);
  const digest = (html: string) =>
    createHash("sha256")
      .update(themed)
      .update(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ""))
      .digest("hex")
      .slice(0, 16);
  const digests = new Map<string, string>();
  const visit = (item: GridItem, frames: string) => {
    const without = (parts: readonly string[]) =>
      parts.reduce((html, part) => html.replace(part, ""), item.html);
    if (item.children !== undefined) {
      const frame = frames + without(item.children.map((c) => c.html));
      for (const child of item.children) visit(child, frame);
      return;
    }
    const parts = item.kpis;
    if (parts !== undefined && parts.length === item.blocks.length) {
      const frame = frames + without(parts);
      item.blocks.forEach((id, i) => {
        digests.set(id, digest(frame + (parts[i] ?? "")));
      });
      return;
    }
    for (const id of item.blocks) digests.set(id, digest(frames + item.html));
  };
  for (const item of dashboardCards(data, theme, usedGeographies(data.blocks))) visit(item, "");
  return data.blocks.map((block) => ({
    id: block.id,
    type: block.type,
    digest: digests.get(block.id) ?? "",
  }));
}

export interface BuildStatus {
  updatedAt: Date | undefined;
  staleAt: Date | undefined;
  lastRun: { at: Date; ok: boolean };
  build?: string;
}

export function statusJson(status: BuildStatus): string {
  return `${JSON.stringify(
    {
      format_version: "1",
      updated_at: status.updatedAt?.toISOString() ?? null,
      stale_at: status.staleAt?.toISOString() ?? null,
      last_run: { at: status.lastRun.at.toISOString(), ok: status.lastRun.ok },
      build: status.build ?? null,
    },
    null,
    2,
  )}\n`;
}

const UNSTAMPED = 'data-hm-build=""';

function stampGeneration(files: Map<string, Uint8Array | string>): string {
  const pages = [...files]
    .filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && entry[0].endsWith(".html"),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const [file, html] of pages) hash.update(file).update("\0").update(html).update("\0");
  const generation = hash.digest("hex").slice(0, 12);
  for (const [file, html] of pages)
    files.set(file, html.replace(UNSTAMPED, `data-hm-build="${generation}"`));
  return generation;
}

function writeOrder(file: string): number {
  if (file === MANIFEST) return 4;
  if (file === "index.html") return 3;
  if (file === STATUS) return 1;
  return file.startsWith(`${ASSET_DIR}/`) ? 0 : 2;
}

export async function writeOutput(
  root: string,
  outDir: string,
  built: ReadonlyMap<string, Uint8Array | string>,
): Promise<CommandResult | undefined> {
  const files = new Map(built);
  files.delete(MANIFEST);
  const owned = [...files.keys()].sort();
  files.set(MANIFEST, `${JSON.stringify({ format_version: "1", files: owned }, null, 2)}\n`);
  const checked = await checkOutDir(root, outDir, new Set(files.keys()));
  if ("refused" in checked) return usageError("HM0004", checked.refused);
  const label = path.relative(root, outDir) || outDir;
  const refuse = (unsafe: string) => usageError("HM0004", `${label}/${unsafe}`);
  const failed = (error: unknown, state: string) => ({
    ...usageError(
      "HM0004",
      `could not write ${label}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}; ${state}`,
      { help: "make the directory and everything in it writable, then run the build again" },
    ),
    exitCode: EXIT.environment,
  });
  const ordered = [...files].sort(
    ([a], [b]) => writeOrder(a) - writeOrder(b) || (a < b ? -1 : a > b ? 1 : 0),
  );
  const staged: { from: string; to: string }[] = [];
  const discard = () => Promise.all(staged.map((s) => rm(s.from, { force: true })));
  try {
    for (const [file, content] of ordered) {
      const target = path.join(outDir, ...file.split("/"));
      const unsafe = await unsafeTarget(outDir, file);
      if (unsafe !== undefined) {
        await discard();
        return refuse(unsafe);
      }
      await mkdir(path.dirname(target), { recursive: true });
      const fresh = await openFresh(target);
      if (fresh === undefined) {
        await discard();
        return refuse(
          `${file}: every temporary name tried next to it already exists; remove the stray *.tmp files or choose another --out`,
        );
      }
      staged.push({ from: fresh.path, to: target });
      try {
        await fresh.handle.writeFile(content);
      } finally {
        await fresh.handle.close();
      }
    }
  } catch (error) {
    await discard();
    return failed(error, "none of its files changed");
  }
  const claimed = `${JSON.stringify({ format_version: "1", files: [...new Set([...checked.previous, ...owned])].sort() }, null, 2)}\n`;
  const manifest = path.join(outDir, ...MANIFEST.split("/"));
  const claim = await openFresh(manifest).catch(() => undefined);
  try {
    if (claim === undefined) throw new Error("no free temporary name for the manifest");
    try {
      await claim.handle.writeFile(claimed);
    } finally {
      await claim.handle.close();
    }
    await rename(claim.path, manifest);
  } catch (error) {
    if (claim !== undefined) await rm(claim.path, { force: true });
    await discard();
    return failed(error, "none of its files changed");
  }
  for (const [i, { from, to }] of staged.entries()) {
    try {
      await rename(from, to);
    } catch (error) {
      await Promise.all(staged.slice(i).map((s) => rm(s.from, { force: true })));
      return failed(
        error,
        "files are replaced in place, so it now mixes this build and the previous one until a build succeeds; the next build takes over every file either one wrote",
      );
    }
  }
  for (const file of checked.previous) {
    if (files.has(file)) continue;
    const unsafe = await unsafeTarget(outDir, file);
    if (unsafe !== undefined) return refuse(unsafe);
    const target = path.join(outDir, ...file.split("/"));
    await rm(target, { force: true });
    for (
      let dir = path.dirname(target);
      dir.startsWith(outDir + path.sep);
      dir = path.dirname(dir)
    ) {
      if (
        !(await rmdir(dir).then(
          () => true,
          () => false,
        ))
      )
        break;
    }
  }
  return undefined;
}

export async function replaceStatus(root: string, outDir: string, status: string): Promise<void> {
  const checked = await checkOutDir(root, outDir, new Set());
  if ("refused" in checked || !checked.previous.includes(STATUS)) return;
  if ((await unsafeTarget(outDir, STATUS)) !== undefined) return;
  const target = path.join(outDir, ...STATUS.split("/"));
  const fresh = await openFresh(target);
  if (fresh === undefined) return;
  try {
    await fresh.handle.writeFile(status);
    await fresh.handle.close();
    await rename(fresh.path, target);
  } catch (error) {
    await fresh.handle.close().catch(() => {});
    await rm(fresh.path, { force: true });
    throw error;
  }
}

function cacheLine(cache: CacheStats): string {
  if (!cache.enabled)
    return `warning: the build cache is off: ${cache.reason}; the build ran without it`;
  const total = cache.hits + cache.misses;
  return `Reused ${cache.hits} of ${total} quer${total === 1 ? "y" : "ies"} from ${cache.dir}/`;
}

/**
 * The <hatchmark-chart> script and the files it loads beside it: its lazily imported chunks and
 * the boundaries of every geography the build's maps draw. The script learns the hashed names of
 * those files and of the fonts when it is written.
 */
export async function elementFiles(
  fonts: Record<string, string>,
  geographies: readonly GeographyId[],
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  const dir = "runtime/elements";
  const root = await packageRoot(path.dirname(fileURLToPath(import.meta.url)));
  const names = await readdir(path.join(root, "assets", dir)).catch(() => [] as string[]);
  if (!names.includes(ELEMENTS)) await readAsset(`${dir}/${ELEMENTS}`);
  for (const name of names.filter((n) => n !== ELEMENTS))
    files.set(`${ASSET_DIR}/${name}`, await readAsset(`${dir}/${name}`));
  const geo: Partial<Record<GeographyId, string>> = {};
  for (const id of [...new Set(geographies)].sort()) {
    const content = new TextEncoder().encode(geographyScript(GEOGRAPHY_DATA[id]));
    const name = hashedName(`geo-${id}.js`, content);
    files.set(`${ASSET_DIR}/${name}`, content);
    geo[id] = name;
  }
  const served = {
    fonts: Object.fromEntries(
      Object.entries(fonts).map(([file, at]) => [file, path.posix.basename(at)]),
    ),
    geo,
  };
  const script = new TextEncoder().encode(
    new TextDecoder()
      .decode(await readAsset(`${dir}/${ELEMENTS}`))
      .replaceAll("__HATCHMARK_ASSETS__", JSON.stringify(served)),
  );
  files.set(`${ASSET_DIR}/${hashedName(ELEMENTS, script)}`, script);
  return files;
}

export async function bundledAssets(
  withPeriods = false,
  geographies: GeographyId[] = [],
  withFreshness = false,
): Promise<{
  files: Map<string, Uint8Array>;
  assetsFrom(prefix: string): PageAssets;
}> {
  const files = new Map<string, Uint8Array>();
  const fonts: Record<string, string> = {};
  for (const font of FONT_FILES) {
    const content = await readAsset(`fonts/${font.file}`);
    const name = hashedName(font.file, content);
    files.set(`${ASSET_DIR}/${name}`, content);
    fonts[font.file] = name;
  }
  files.set(`${ASSET_DIR}/OFL.txt`, await readAsset("fonts/OFL.txt"));
  const runtime = await readAsset("runtime/hatchmark.js");
  const runtimeName = hashedName("hatchmark.js", runtime);
  files.set(`${ASSET_DIR}/${runtimeName}`, runtime);
  let periodsName: string | undefined;
  if (withPeriods) {
    const engine = await readAsset("runtime/hatchmark-periods.js");
    periodsName = hashedName("hatchmark-periods.js", engine);
    files.set(`${ASSET_DIR}/${periodsName}`, engine);
  }
  let freshnessName: string | undefined;
  if (withFreshness) {
    const script = await readAsset("runtime/hatchmark-freshness.js");
    freshnessName = hashedName("hatchmark-freshness.js", script);
    files.set(`${ASSET_DIR}/${freshnessName}`, script);
  }
  const geo: Partial<Record<GeographyId, string>> = {};
  for (const id of [...geographies].sort()) {
    const content = new TextEncoder().encode(geographyScript(GEOGRAPHY_DATA[id]));
    const name = hashedName(`geo-${id}.js`, content);
    files.set(`${ASSET_DIR}/${name}`, content);
    geo[id] = name;
  }
  return {
    files,
    assetsFrom: (prefix) => ({
      runtime: `${prefix}${ASSET_DIR}/${runtimeName}`,
      ...(periodsName ? { periods: `${prefix}${ASSET_DIR}/${periodsName}` } : {}),
      ...(freshnessName ? { freshness: `${prefix}${ASSET_DIR}/${freshnessName}` } : {}),
      ...(Object.keys(geo).length > 0
        ? {
            geo: Object.fromEntries(
              Object.entries(geo).map(([id, name]) => [id, `${prefix}${ASSET_DIR}/${name}`]),
            ),
          }
        : {}),
      fonts: Object.fromEntries(
        Object.entries(fonts).map(([file, name]) => [file, `${prefix}${ASSET_DIR}/${name}`]),
      ),
    }),
  };
}

/** The project's icon files under hashed names in the asset directory, and their URLs. */
export function faviconAssets(project: Project | undefined): {
  files: Map<string, Uint8Array>;
  assetsFrom(prefix: string): Pick<PageAssets, "icons">;
} {
  const files = new Map<string, Uint8Array>();
  const names: Partial<Record<FaviconFile, string>> = {};
  for (const { file, bytes } of project?.favicons ?? []) {
    names[file] = hashedName(file, bytes);
    files.set(`${ASSET_DIR}/${names[file]}`, bytes);
  }
  return {
    files,
    assetsFrom: (prefix) =>
      files.size === 0
        ? {}
        : {
            icons: Object.fromEntries(
              Object.entries(names).map(([file, name]) => [file, `${prefix}${ASSET_DIR}/${name}`]),
            ),
          },
  };
}

/** The project's navigation, and the page the site root opens. */
export function siteNav(project: Project): {
  groups: NavGroup[];
  first?: { name: string; title: string };
} {
  const config = project.config.spec?.nav;
  const groups = projectNav(
    config,
    [...project.dashboards.values()]
      .flatMap((f) =>
        f.spec === undefined
          ? []
          : [{ name: f.name, title: f.spec.title, report: f.report !== undefined }],
      )
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  );
  const first = groups[0]?.links[0];
  return first === undefined
    ? { groups }
    : { groups, first: { name: first.name, title: first.label } };
}

/** The theme in the project's palette and the logo its pages are drawn with. */
export function pageLook(project: Project): { theme: Theme; logo?: string } {
  const theme = themeFor(project.config.spec?.palette ?? "bluebell");
  return project.logo === undefined ? { theme } : { theme, logo: project.logo };
}

/** The distinct_sets field of build --json and check --json. */
export function distinctSets(
  sets: readonly DistinctSet[],
): { dashboard: string; filter: string; metric: string; adds_up: boolean }[] {
  return sets.map((s) => ({
    dashboard: s.dashboard,
    filter: s.filter,
    metric: s.metric,
    adds_up: s.addsUp,
  }));
}

export function sourceNames(config: ProjectConfig): string[] {
  return [
    ...new Set(
      Object.entries(config.sources).flatMap(([name, s]) =>
        s.type === "lookup"
          ? []
          : isFileSource(s)
            ? [path.posix.basename(s.path)]
            : ["table" in s && s.table !== undefined ? s.table : name],
      ),
    ),
  ].sort();
}

const MARKUP_ALLOWANCE = 500_000;

function pickRoom(states: SegmentData | undefined, periods: PeriodData | undefined): number {
  const bytes = (value: unknown) =>
    value === undefined ? 0 : new TextEncoder().encode(JSON.stringify(value)).length;
  return PAGE_BUDGET - MARKUP_ALLOWANCE - bytes(states) - bytes(periods);
}

export async function periodPage(
  project: Project,
  name: string,
  executor: DashboardExecutor,
  built: DashboardData,
  now: Date,
): Promise<{ page: Page; diagnostics: Diagnostic[]; distinct: DistinctSet[] }> {
  const withSpan = (d: DashboardData, p: PeriodData | undefined) => {
    const span = p?.custom?.span;
    return span && d.periodFilter ? { ...d, periodFilter: { ...d.periodFilter, custom: span } } : d;
  };
  const segments = await runSegmentData(project, name, executor, built, now);
  const data = segments.page ?? built;
  const states = segments.data;
  const all =
    data.periodFilter === undefined || states === undefined
      ? undefined
      : states.states[
          stateKey(
            (states.selects ?? []).map(() => []),
            "",
          )
        ];
  const widest =
    all === undefined || states === undefined
      ? undefined
      : await runPeriodData(project, name, executor, all.data, now, stateBindings(states, all));
  let spanStart = widest?.data?.custom?.span.start;
  const shown =
    segments.page === undefined || states === undefined
      ? undefined
      : Object.values(states.states).find((state) => state.data === data);
  let periods =
    widest !== undefined && all?.data === data
      ? widest
      : await runPeriodData(
          project,
          name,
          executor,
          data,
          now,
          states && shown ? stateBindings(states, shown) : {},
          spanStart,
        );
  const distinct = await distinctChecks(project, name, executor, now);
  const owns = new Map<SegmentData["states"][string], Awaited<ReturnType<typeof runPeriodData>>>();
  if (states !== undefined && data.periodFilter !== undefined) {
    const run = (state: SegmentData["states"][string]) =>
      runPeriodData(
        project,
        name,
        executor,
        state.data,
        now,
        stateBindings(states, state),
        spanStart,
      );
    for (const state of Object.values(states.states))
      owns.set(
        state,
        state.data === data
          ? periods
          : state === all && widest !== undefined
            ? widest
            : await run(state),
      );
    if (spanStart === undefined) {
      spanStart = [...owns.values()]
        .flatMap((own) => (own.data?.custom ? [own.data.custom.span.start] : []))
        .sort()[0];
      for (const [state, own] of owns) {
        if (spanStart === undefined || own.data?.custom?.span.start === spanStart) continue;
        const again = await run(state);
        owns.set(state, again);
        if (state.data === data) periods = again;
      }
    }
  }
  const diagnostics = [...periods.diagnostics, ...segments.diagnostics, ...distinct.diagnostics];
  for (const [state, own] of owns) {
    diagnostics.push(...(state.data === data ? [] : own.diagnostics));
    if (own.data) {
      state.periods = own.data;
      state.data = withSpan(state.data, own.data);
    }
  }
  const views = [
    data,
    ...(states === undefined
      ? Object.values(periods.data?.presets ?? {})
      : Object.values(states.states).flatMap((state) =>
          state.periods === undefined ? [state.data] : Object.values(state.periods.presets),
        )),
  ];
  diagnostics.push(...symbolSizeDiagnostics(project, name, views));
  diagnostics.push(...thresholdScaleDiagnostics(project, name, views));
  const crossed = await runCrossfilterStates(
    project,
    name,
    executor,
    states,
    { data: withSpan(data, periods.data), ...(periods.data ? { periods: periods.data } : {}) },
    pickRoom(states, periods.data),
    async (pages) => {
      if (data.periodFilter === undefined) return pages.map(() => []);
      const runs = await runPeriodDataMany(
        project,
        name,
        executor,
        pages.map(({ state, bindings }) => ({ base: state.data, bindings })),
        now,
        spanStart,
      );
      return pages.map(({ state }, i) => {
        const own = runs[i];
        if (own?.data) {
          state.periods = own.data;
          state.data = withSpan(state.data, own.data);
        }
        return (own?.diagnostics ?? []).filter(
          (d) => d.severity === "error" || d.code === "HM4061",
        );
      });
    },
    now,
  );
  diagnostics.push(...crossed.diagnostics);
  const picked = crossed.data;
  if (picked !== undefined && segments.combined !== undefined) {
    const combined = segments.combined;
    const bases = Object.entries(picked.states).filter(([, state]) =>
      combined.every((id) => (state.select?.[id] ?? []).length === 0),
    );
    const built: CombineData["bases"] = {};
    let shared: Omit<CombineData, "selects" | "bases"> | undefined;
    let adds: string[] | undefined;
    for (const [key, state] of bases) {
      const cubes = await runCubeData(
        project,
        name,
        executor,
        state.data,
        now,
        stateBindings(picked, state),
        spanStart,
        combined,
        distinct.checks.adds,
      );
      if (cubes.failed) diagnostics.push(...cubes.diagnostics);
      if (cubes.data === undefined) continue;
      const { span, context, queries, cubes: own, textOrder, ...rest } = cubes.data;
      shared ??= rest;
      adds ??= cubes.adds;
      built[key] = {
        span,
        context,
        queries,
        cubes: own,
        textOrder,
        ...(cubes.exact && Object.values(cubes.exact).some((e) => Object.keys(e).length > 0)
          ? { exact: cubes.exact }
          : {}),
      };
    }
    if (shared !== undefined)
      picked.combine = { selects: combined, ...shared, ...(adds ? { adds } : {}), bases: built };
  }
  return {
    page: {
      data: withSpan(data, periods.data),
      ...(periods.data ? { periods: periods.data } : {}),
      ...(picked ? { segments: picked } : {}),
    },
    diagnostics,
    distinct: distinct.checks.sets,
  };
}

export async function runAll(
  root: string,
  project: Project,
  config: ProjectConfig,
  deps: BuildDeps,
  useCache: boolean,
  loaded: readonly Diagnostic[],
  databases: DatabaseStore,
  only?: string,
): Promise<{
  pages: Page[];
  diagnostics: Diagnostic[];
  distinct: DistinctSet[];
  cache?: CacheStats;
}> {
  const pages: Page[] = [];
  const distinct: DistinctSet[] = [];
  const diagnostics = new Map<string, Diagnostic>();
  const add = (d: Diagnostic) => {
    const located =
      d.file === undefined
        ? [...diagnostics].find(([, l]) => {
            const source = /^\/sources\/([^/]+)/.exec(l.pointer ?? "")?.[1];
            return l.code === d.code && source !== undefined && d.message.includes(`"${source}"`);
          })
        : undefined;
    if (located === undefined) {
      diagnostics.set(JSON.stringify(d), d);
      return;
    }
    const { help: _, ...at } = located[1];
    const merged: Diagnostic = {
      ...at,
      severity: d.severity,
      message: d.message,
      ...(d.help !== undefined ? { help: d.help } : {}),
    };
    diagnostics.delete(located[0]);
    diagnostics.set(JSON.stringify(merged), merged);
  };
  for (const d of loaded) diagnostics.set(JSON.stringify(d), d);
  for (const d of [...parseDiagnostics(project), ...checkReferences(project)]) {
    if (d.severity === "warning") diagnostics.set(JSON.stringify(d), d);
  }
  const cached = useCache
    ? await createCachedExecutor({
        root,
        config,
        createInner: (at, _, state, snapshot) =>
          deps.createExecutor({ root: at, config, databases, state, snapshot }),
        sweep: only === undefined,
        databases,
      })
    : undefined;
  const executor =
    cached ??
    (await deps.createExecutor({
      root,
      config,
      databases,
      ...(databases.state === undefined ? {} : { state: databases.state }),
    }));
  const crossed = checkedOnce({ ...project, crossfilter: true });
  try {
    for (const name of only === undefined ? [...project.dashboards.keys()].sort() : [only]) {
      const now = new Date();
      const reusing = reusingResults(executor);
      const result = await deps.runDashboard(crossed, name, reusing, now);
      for (const d of result.diagnostics) add(d);
      if (result.data === undefined) continue;
      const file = project.dashboards.get(name);
      if (result.data.asOf === undefined && file !== undefined) {
        for (const d of unusedPeriods(file)) add(d);
      }
      const page = await periodPage(crossed, name, reusing, result.data, now);
      for (const d of page.diagnostics) add(d);
      distinct.push(...page.distinct);
      pages.push(page.page);
    }
  } finally {
    await executor.close();
    await databases.close();
  }
  return {
    pages,
    diagnostics: [...diagnostics.values()],
    distinct,
    ...(cached !== undefined ? { cache: cached.stats() } : {}),
  };
}
