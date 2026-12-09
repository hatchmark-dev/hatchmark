import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cssPaint,
  DEFAULT_THEME,
  type GridItem,
  gridItems,
  type PageAssets,
  type PageLink,
  pageHead,
  pageLinks,
  pageLinksScript,
  pageSections,
  renderDashboardPage,
  renderRootPage,
  scriptJson,
} from "@hatchmark/render/index.js";
import { NAV_LAYOUTS } from "@hatchmark/render/spec/layout.js";
import { esc } from "@hatchmark/render/svg.js";
import type { Plugin, ViteDevServer } from "vite";
import {
  type BuildDeps,
  bundledAssets,
  faviconAssets,
  type Page,
  pageLook,
  periodPage,
  siteNav,
  sourceNames,
} from "../cli/commands/build.js";
import {
  appliedFilters,
  checkedOnce,
  type DashboardData,
  type DashboardExecutor,
  planDashboard,
  reusingResults,
  runDashboard,
  unusedPeriods,
} from "../compiler/index.js";
import {
  createReport,
  type Diagnostic,
  type DiagnosticReport,
  docsCommand,
  renderHuman,
} from "../diagnostics/index.js";
import { GEOGRAPHY_DATA, usedGeographies } from "../geo/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
  openStagedSources,
  projectPath,
  type StagedSources,
} from "../node/index.js";
import {
  CONFIG_FILE,
  checkReferences,
  DASHBOARD_PATH_PATTERN,
  type GeographyId,
  isFileSource,
  loadProject,
  looksLikeFavicon,
  normalizePath,
  type Project,
  type ProjectConfig,
  type ProjectHost,
  pageHref,
  pageRoot,
  parseDiagnostics,
  REPORTS_DIR,
  UNREAD_CONFIG_FILES,
} from "../spec/index.js";
import { overlayHtml } from "./overlay.js";

const ASSET_TYPES: Record<string, string> = {
  ".js": "text/javascript",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const CLIENT_FILE = fileURLToPath(new URL("../../runtime/dev-client.ts", import.meta.url));
const CLIENT_ID = "virtual:hatchmark-dev-client";
const DEBOUNCE_MS = 20;
// Vite's bundled chokidar drops a repeat change event for the same path within 50 ms, so a
// second save inside that window gets no event.
const RECHECK_MS = 100;
// Many editors save by truncating the file and then writing it, so the watcher can report a file
// that is still empty. Rebuilds keep reading its content from the last successful rebuild until it
// is written, removed, or the wait ends.
const EMPTY_SAVE_WAIT_MS = 1000;
const EMPTY_POLL_MS = 10;
const INDEX = "/";
const WATCH_READY_MS = 15_000;

// chokidar emits "ready" once and has no public flag for it, so a late listener checks
// _readyEmitted. Edits made before "ready" can be missed on Linux, and an error in the first scan
// can keep "ready" from ever coming.
export function waitForWatcher(watcher: EventEmitter, timeoutMs: number): Promise<void> {
  if ((watcher as { _readyEmitted?: boolean })._readyEmitted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    const onError = (error: Error) => {
      failure ??= error;
    };
    const settle = () => {
      clearTimeout(timer);
      watcher.off("ready", onReady);
      watcher.off("error", onError);
    };
    const onReady = () => {
      settle();
      resolve();
    };
    const timer = setTimeout(() => {
      settle();
      const cause = failure === undefined ? "" : `: ${failure.message}`;
      const message = `the file watcher did not finish scanning the project within ${timeoutMs / 1000} s${cause}`;
      reject(Object.assign(new Error(message), { code: "EWATCH" }));
    }, timeoutMs);
    timer.unref();
    watcher.on("ready", onReady);
    watcher.on("error", onError);
  });
}

export interface CardUpdate {
  section?: number;
  index: number;
  kpi?: number;
  html: string;
}

export type DevEvent =
  | {
      event: "hatchmark:update";
      data: { dashboard: string; cards: CardUpdate[]; periods?: string; segments?: string };
    }
  | { event: "hatchmark:reload"; data: { dashboard?: string } }
  | { event: "hatchmark:error"; data: { overlay: string; diagnostics: Diagnostic[] } }
  | { event: "hatchmark:ok"; data: Record<string, never> };

type PageEvent = Extract<DevEvent, { event: "hatchmark:update" | "hatchmark:reload" }>;

export interface DevOptions {
  root: string;
  port?: number;
  host?: string;
  open?: boolean;
  log(text: string): void;
  color?: boolean;
  deps?: BuildDeps;
  onEvent?(event: DevEvent): void;
  /** Where database sources' connection strings come from; process.env when absent. */
  env?: Readonly<Record<string, string | undefined>>;
  /** How long a project file that a save left empty keeps its last content; 1000 ms when absent. */
  emptySaveWaitMs?: number;
}

export interface DevServer {
  url: string;
  urls: string[];
  // Vite rejects HMR websocket upgrades from a browser origin that lack ?token=.
  token: string;
  idle(): Promise<void>;
  close(): Promise<void>;
}

interface Rendered {
  data: DashboardData;
  shell: string;
  periods: string;
  segments: string;
  sections: GridItem[][];
  html: string;
}

function scriptBody(html: string, attribute: string): [rest: string, body: string] {
  const start = html.indexOf(`<script type="application/json" ${attribute}`);
  if (start < 0) return [html, ""];
  const from = html.indexOf(">", start) + 1;
  const to = html.indexOf("</script>", from);
  return [`${html.slice(0, from)}${html.slice(to)}`, html.slice(from, to)];
}

const dedupe = (diagnostics: Diagnostic[]) => [
  ...new Map(diagnostics.map((d) => [JSON.stringify(d), d])).values(),
];

const internal = (error: unknown): Diagnostic => ({
  code: "HM9001",
  severity: "error",
  message: `internal error: ${error instanceof Error ? error.message : String(error)}`,
  docs: docsCommand("HM9001"),
});

export function diffPages(before: Rendered, after: Rendered): CardUpdate[] | undefined {
  if (
    before.shell !== after.shell ||
    before.sections.length !== after.sections.length ||
    before.sections.some((items, s) => items.length !== after.sections[s]?.length)
  ) {
    return undefined;
  }
  const open = (html: string) => html.slice(0, html.indexOf(">") + 1);
  const report = after.data.report !== undefined;
  const cards: CardUpdate[] = [];
  for (const [s, items] of before.sections.entries()) {
    const where = report ? { section: s } : {};
    for (const [index, a] of items.entries()) {
      const b = after.sections[s]?.[index];
      if (b === undefined || a.blocks.join("\0") !== b.blocks.join("\0")) return undefined;
      if (a.html === b.html) continue;
      if (open(a.html) !== open(b.html)) return undefined;
      if (a.kpis === undefined || b.kpis === undefined) {
        cards.push({ ...where, index, html: b.html });
        continue;
      }
      for (const [kpi, html] of b.kpis.entries()) {
        const was = a.kpis[kpi] ?? "";
        if (html === was) continue;
        if (open(html) !== open(was)) return undefined;
        cards.push({ ...where, index, kpi, html });
      }
    }
  }
  return cards;
}

export async function startDevServer(
  options: DevOptions,
): Promise<{ server: DevServer } | { report: DiagnosticReport }> {
  const root = await realpath(options.root).catch(() => options.root);
  const deps = options.deps ?? { createExecutor: createDuckDbExecutor, runDashboard };
  const env = options.env ?? process.env;
  const databases = createDatabaseStore({ root, env });
  let texts = new Map<string, string>();
  let reading: Map<string, string> | undefined;
  let invalidated = new Set<string>();
  const held = new Map<string, object>();
  const forget = (file: string) => {
    texts.delete(file);
    reading?.delete(file);
    invalidated.add(file);
    held.delete(file);
  };
  const nodeHost = nodeProjectHost(root, env, databases);
  const host: ProjectHost = {
    ...nodeHost,
    readText: async (file) => {
      const at = projectPath(root, file);
      const cached = invalidated.has(at) ? undefined : texts.get(at);
      if (held.has(at) && cached !== undefined) {
        reading?.set(at, cached);
        return cached;
      }
      const text = await nodeHost.readText(file);
      if (text === "" && cached !== undefined && !invalidated.has(at)) {
        hold(at);
        reading?.set(at, cached);
        return cached;
      }
      if (text && !invalidated.has(at)) reading?.set(at, text);
      return text;
    },
  };
  const first = await loadProject(host);
  if (first.project === undefined) return { report: createReport(first.diagnostics) };

  const assets = await bundledAssets(true, Object.keys(GEOGRAPHY_DATA) as GeographyId[], false);
  let icons = faviconAssets(undefined);
  const pageAssets = (prefix: string): PageAssets => ({
    ...assets.assetsFrom(prefix),
    ...icons.assetsFrom(prefix),
  });
  let project: Project | undefined;
  let config: ProjectConfig | undefined;
  let executor: (DashboardExecutor & { close(): Promise<void> }) | undefined;
  let staged: StagedSources | undefined;
  let pushing = false;
  const pages = new Map<string, Rendered>();
  let settled = true;
  let links: PageLink[] | undefined;
  const plans = new Map<string, string | undefined>();
  const runDiagnostics = new Map<string, Diagnostic[]>();
  let projectDiagnostics: Diagnostic[] = [];
  let errors: DiagnosticReport | undefined;
  let logged = "";
  let indexKey = "";
  let nav: ReturnType<typeof siteNav> = { groups: [] };
  const hasNav = () => nav.groups.flatMap((g) => g.links).length > 1;
  const watched = new Set<string>();
  const removedFiles = new Map<string, { file: string; report: boolean }>();
  let vite: ViteDevServer | undefined;
  let booted = false;
  let watcherReady: Promise<void> | undefined;
  const instance = randomUUID();
  let events = 0;
  const version = () => `${instance}:${events}`;

  const send = (message: DevEvent) => {
    events++;
    options.onEvent?.(message);
    vite?.ws.send({ type: "custom", event: message.event, data: message.data });
  };

  const sourcePaths = (spec: ProjectConfig | undefined) => {
    const files = new Map<string, string[]>();
    for (const [name, s] of Object.entries(spec?.sources ?? {})) {
      if (!isFileSource(s)) continue;
      const file = path.resolve(root, s.path);
      files.set(file, [...(files.get(file) ?? []), name]);
    }
    return files;
  };
  const logoPath = (spec: ProjectConfig | undefined) =>
    spec?.brand?.logo === undefined ? undefined : projectPath(root, normalizePath(spec.brand.logo));

  const render = ({ data, periods, segments }: Page): Rendered => {
    const geographies = usedGeographies(data.blocks);
    const html = renderDashboardPage(data, {
      assets: pageAssets(pageRoot(data.name)),
      ...(project ? pageLook(project) : {}),
      ...(links ? { pages: links } : {}),
      sources: config ? sourceNames(config) : [],
      geographies,
      ...(hasNav() ? { nav: { groups: nav.groups, current: data.name } } : {}),
      ...(periods ? { periods } : {}),
      ...(segments ? { segments } : {}),
    });
    const ctx = {
      data,
      theme: project ? pageLook(project).theme : DEFAULT_THEME,
      paint: cssPaint,
      geographies,
      ...(hasNav() ? { layouts: NAV_LAYOUTS } : {}),
    };
    const sections = pageSections(data).map((blocks) => gridItems(blocks, ctx));
    let cut = html;
    let from = 0;
    for (const items of sections) {
      const grid = items.map((i) => i.html).join("");
      const at = cut.indexOf(grid, from);
      if (at < 0) continue;
      cut = `${cut.slice(0, at)}${cut.slice(at + grid.length)}`;
      from = at;
    }
    const [withoutPeriods, periodsJson] = scriptBody(cut, "data-hm-periods");
    const [shell, segmentsJson] = scriptBody(withoutPeriods, "data-hm-segments");
    return { data, shell, periods: periodsJson, segments: segmentsJson, sections, html };
  };

  const rebuild = async (changed: ReadonlySet<string> | "all"): Promise<void> => {
    const started = performance.now();
    for (const file of changed === "all" ? [] : changed) {
      const now = await stat(file).catch(() => undefined);
      stamps.set(file, now ? stampOf(now) : "missing");
      if (now === undefined) forget(file);
      else if (now.size === 0 && texts.has(file)) hold(file);
    }
    reading = new Map();
    invalidated = new Set();
    const loaded = await loadProject(host);
    const next = loaded.project;
    const spec = next?.config.spec;
    projectDiagnostics = next
      ? dedupe([...loaded.diagnostics, ...parseDiagnostics(next), ...checkReferences(next)])
      : loaded.diagnostics;
    const updates: PageEvent[] = [];
    if (next !== undefined && spec !== undefined) {
      const configChanged =
        changed === "all" ||
        next.config.document.text !== project?.config.document.text ||
        next.logo !== project?.logo;
      const paths = sourcePaths(spec);
      const dataChanged = new Set(
        changed === "all" ? [] : [...changed].flatMap((f) => paths.get(f) ?? []),
      );
      const logo = logoPath(spec);
      for (const file of logo === undefined ? paths.keys() : [...paths.keys(), logo]) {
        if (watched.has(file)) continue;
        watched.add(file);
        vite?.watcher.add(file);
      }
      const textOf = (
        files: Map<string, { document: { text: string } }> | undefined,
        name: string,
      ) => files?.get(name)?.document.text;
      const changedMetrics = new Set(
        [...new Set([...(project?.metrics.keys() ?? []), ...next.metrics.keys()])].filter(
          (name) => textOf(project?.metrics, name) !== textOf(next.metrics, name),
        ),
      );
      const segmentsChanged = [
        ...new Set([...(project?.segments.keys() ?? []), ...next.segments.keys()]),
      ].some((name) => textOf(project?.segments, name) !== textOf(next.segments, name));
      const nextPlans = new Map(
        [...next.dashboards.keys()].map((name) => {
          try {
            return [name, planDashboard(next, name).plan];
          } catch {
            return [name, undefined];
          }
        }),
      );
      const nextLinks = pageLinks(
        [...next.dashboards].map(([name, { spec }]) => {
          const plan = nextPlans.get(name);
          return {
            name,
            spec:
              spec === undefined || plan === undefined
                ? spec
                : { filters: appliedFilters(spec.filters ?? [], plan) },
          };
        }),
      );
      const linksToggled = (nextLinks === undefined) !== (links === undefined);
      const reloadAll = !settled || JSON.stringify(nextLinks) !== JSON.stringify(links);
      const recovering = !settled;
      settled = false;
      links = nextLinks;
      pushing = Object.values(spec.sources).some(
        (s) => s.type === "postgres" && s.read === "aggregate",
      );
      if (configChanged || dataChanged.size > 0 || executor === undefined) {
        await executor?.close();
        executor = undefined;
        staged ??= await openStagedSources({ config: spec, state: databases.state });
        executor = await deps.createExecutor({
          root,
          config: spec,
          databases,
          state: databases.state,
          staged,
        });
      }
      const nextIcons = faviconAssets(next);
      const iconsChanged =
        JSON.stringify([...nextIcons.files.keys()]) !== JSON.stringify([...icons.files.keys()]);
      icons = nextIcons;
      const previous = project;
      project = next;
      config = spec;
      const navBefore = JSON.stringify(nav.groups);
      nav = siteNav(next);
      const navChanged = JSON.stringify(nav.groups) !== navBefore;
      for (const name of new Set([
        ...(previous?.dashboards.keys() ?? []),
        ...pages.keys(),
        ...runDiagnostics.keys(),
      ])) {
        if (next.dashboards.has(name)) {
          removedFiles.delete(name);
          continue;
        }
        const file = previous?.dashboards.get(name);
        if (file) removedFiles.set(name, { file: file.file, report: file.report !== undefined });
        updates.push({ event: "hatchmark:reload", data: { dashboard: name } });
        pages.delete(name);
        plans.delete(name);
        runDiagnostics.delete(name);
      }
      const crossed = checkedOnce({ ...next, crossfilter: true });
      for (const name of [...next.dashboards.keys()].sort()) {
        const plan = nextPlans.get(name);
        const planKey = plan === undefined ? undefined : JSON.stringify(plan);
        const reads = new Set([
          ...(plan?.queries.flatMap((q) => [q.source, ...Object.keys(q.tables ?? {})]) ?? []),
          ...(plan?.horizons.map((h) => h.source) ?? []),
        ]);
        const page = pages.get(name);
        if (previous !== undefined && !previous.dashboards.has(name)) {
          updates.push({ event: "hatchmark:reload", data: { dashboard: name } });
        }
        const affected =
          recovering ||
          configChanged ||
          iconsChanged ||
          navChanged ||
          segmentsChanged ||
          linksToggled ||
          page === undefined ||
          (runDiagnostics.get(name) ?? []).some((d) => d.severity === "error") ||
          textOf(previous?.dashboards, name) !== textOf(next.dashboards, name) ||
          planKey === undefined ||
          planKey !== plans.get(name) ||
          [...reads].some((s) => dataChanged.has(s)) ||
          Object.keys(page.data.metrics).some((m) => changedMetrics.has(m));
        plans.set(name, planKey);
        if (!affected) continue;
        const now = new Date();
        const reusing = reusingResults(executor);
        const result = await deps.runDashboard(crossed, name, reusing, now);
        if (result.data === undefined) {
          runDiagnostics.set(name, result.diagnostics);
          continue;
        }
        const file = next.dashboards.get(name);
        const unused = result.data.asOf === undefined && file ? unusedPeriods(file) : [];
        const period = await periodPage(crossed, name, reusing, result.data, now);
        runDiagnostics.set(name, [...result.diagnostics, ...unused, ...period.diagnostics]);
        const rendered = render(period.page);
        pages.set(name, rendered);
        const cards = page === undefined ? undefined : diffPages(page, rendered);
        if (cards === undefined) {
          updates.push({ event: "hatchmark:reload", data: { dashboard: name } });
        } else if (
          cards.length > 0 ||
          page?.periods !== rendered.periods ||
          page?.segments !== rendered.segments
        ) {
          const periods = page?.periods === rendered.periods ? {} : { periods: rendered.periods };
          const segments =
            page?.segments === rendered.segments ? {} : { segments: rendered.segments };
          updates.push({
            event: "hatchmark:update",
            data: { dashboard: name, cards, ...periods, ...segments },
          });
        }
      }
      settled = true;
      if (reloadAll) {
        for (const name of [...next.dashboards.keys(), INDEX]) {
          updates.push({ event: "hatchmark:reload", data: { dashboard: name } });
        }
      }
      const key = JSON.stringify([
        spec.name,
        spec.palette,
        next.logo,
        [...icons.files.keys()],
        [...next.dashboards.keys()].sort(),
        [...pages.values()].map((p) => [p.data.name, p.data.title, p.data.description]),
      ]);
      if (key !== indexKey && indexKey !== "") {
        updates.push({ event: "hatchmark:reload", data: { dashboard: INDEX } });
      }
      indexKey = key;
    }
    const diagnostics = dedupe([...projectDiagnostics, ...[...runDiagnostics.values()].flat()]);
    texts = diagnostics.some((d) => d.severity === "error") ? new Map() : (reading ?? new Map());
    reading = undefined;
    report(diagnostics, updates, performance.now() - started);
  };

  const report = (diagnostics: Diagnostic[], updates: PageEvent[], ms: number) => {
    const result = createReport(diagnostics);
    const text = renderHuman(result, { color: false });
    if (text !== logged && (result.error_count > 0 || result.warning_count > 0 || errors)) {
      options.log(`${renderHuman(result, { color: options.color ?? false })}\n`);
    }
    logged = text;
    if (result.error_count > 0) {
      const overlay = overlayHtml(result);
      if (errors === undefined || renderHuman(errors) !== text) {
        send({ event: "hatchmark:error", data: { overlay, diagnostics: result.diagnostics } });
      }
      errors = result;
    } else if (errors !== undefined) {
      errors = undefined;
      send({ event: "hatchmark:ok", data: {} });
    }
    if (!booted || updates.length === 0) return;
    const sent = new Set<string>();
    for (const update of updates) {
      const key = JSON.stringify(update);
      if (!sent.has(key)) send(update);
      sent.add(key);
    }
    const what = updates.map((u) =>
      u.event === "hatchmark:update"
        ? `${u.data.dashboard}: ${u.data.cards.length} card${u.data.cards.length === 1 ? "" : "s"} updated`
        : `${u.data.dashboard === INDEX ? "index" : u.data.dashboard}: reloaded`,
    );
    options.log(`${what.join(", ")} (${Math.round(ms)} ms)\n`);
  };

  const stamps = new Map<string, string>();
  const stampOf = (s: Stats) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  const stamp = (file: string) => stat(file).then(stampOf, () => "missing");
  const rechecks = new Set<ReturnType<typeof setTimeout>>();
  const hold = (file: string) => {
    if (held.has(file)) return;
    const token = {};
    held.set(file, token);
    const deadline = performance.now() + (options.emptySaveWaitMs ?? EMPTY_SAVE_WAIT_MS);
    const poll = () => {
      const timeout = setTimeout(async () => {
        rechecks.delete(timeout);
        const now = await stat(file).catch(() => undefined);
        if (closed || held.get(file) !== token) return;
        if (now?.size === 0 && performance.now() < deadline) return poll();
        held.delete(file);
        if (now?.size === 0) texts.delete(file);
        onFile(file);
      }, EMPTY_POLL_MS);
      rechecks.add(timeout);
    };
    poll();
  };
  const recheck = (changed: ReadonlySet<string>) => {
    const timeout = setTimeout(() => {
      rechecks.delete(timeout);
      for (const file of changed) {
        void stamp(file).then((now) => {
          if (now !== stamps.get(file)) onFile(file);
        });
      }
    }, RECHECK_MS);
    rechecks.add(timeout);
  };
  let closed = false;
  let pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<void> = Promise.resolve();
  const endPushedTransactions = async () => {
    if (!pushing) return;
    const ending = executor;
    executor = undefined;
    await ending?.close();
  };
  const enqueue = (changed: ReadonlySet<string> | "all") => {
    chain = chain.then(() =>
      rebuild(changed)
        .finally(endPushedTransactions)
        .catch((error: unknown) => {
          options.log(
            `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
          );
          texts = new Map();
          reading = undefined;
          report([...projectDiagnostics, internal(error)], [], 0);
        }),
    );
    return chain;
  };
  const relevant = (file: string): boolean => {
    const rel = path.relative(root, file);
    if (rel === CONFIG_FILE || UNREAD_CONFIG_FILES.includes(rel)) return true;
    if (sourcePaths(config).has(file) || logoPath(config) === file) return true;
    if (looksLikeFavicon(rel)) return true;
    if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
    const dirs = [
      config?.metricsDir ?? "metrics",
      config?.dashboardsDir ?? "dashboards",
      REPORTS_DIR,
      config?.segmentsDir ?? "segments",
      config?.dataDir ?? "data",
    ];
    return dirs.some((dir) => rel.startsWith(`${path.normalize(dir)}${path.sep}`));
  };
  const onFile = (file: string) => {
    if (closed || !relevant(file)) return;
    pending.add(file);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const changed = pending;
      pending = new Set();
      timer = undefined;
      void enqueue(changed).then(() => recheck(changed));
    }, DEBOUNCE_MS);
  };

  await enqueue("all");
  booted = true;

  const page = (name: string | undefined, removed = false): string => {
    const gone = name === undefined ? undefined : removedFiles.get(name);
    const state = `<script type="application/json" id="hm-dev">${scriptJson({ dashboard: name ?? INDEX, version: version() })}</script>`;
    const client = `${state}<script type="module" src="/@vite/client"></script><script type="module" src="/@id/${CLIENT_ID}"></script>`;
    let html: string;
    const rendered = name === undefined ? undefined : pages.get(name);
    if (rendered) {
      html = rendered.html.replace(
        /<script type="application\/json" data-hm-pages[^>]*>.*?<\/script>/,
        () => (links && name ? pageLinksScript(links, name) : ""),
      );
    } else if (name === undefined && nav.first !== undefined && config) {
      html = renderRootPage(config.name ?? "", nav.first);
    } else {
      html = statePage(
        pageAssets(name === undefined ? "" : pageRoot(name)),
        removed ? `${gone?.report ? "Report" : "Dashboard"} removed` : "Waiting for a good build",
        removed
          ? `${gone?.file ?? `${config?.dashboardsDir ?? "dashboards"}/${name}.yaml`} does not exist. This page reloads when it comes back.`
          : "This page reloads when the dashboard builds.",
      );
    }
    const overlay = errors ? overlayHtml(errors) : "";
    return html.replace("</head>", `${client}</head>`).replace("</body>", `${overlay}</body>`);
  };

  const statePage = (urls: PageAssets, heading: string, caption: string) =>
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Hatchmark dev</title>\n${pageHead(urls)}\n</head>\n<body>\n<div class="hm-root"><div class="hm-page"><header class="hm-header"><div class="hm-titles"><div class="hm-brand"><span class="hm-logo" aria-hidden="true"></span>${esc(config?.name ?? "Hatchmark")}</div><div class="hm-title"><h1>${esc(heading)}</h1><p class="hm-caption">${esc(caption)}</p></div></div></header></div></div>\n</body>\n</html>\n`;

  const plugin: Plugin = {
    name: "hatchmark",
    resolveId: (id) => (id === CLIENT_ID ? CLIENT_FILE : undefined),
    configureServer(server) {
      watcherReady = waitForWatcher(server.watcher, WATCH_READY_MS);
      watcherReady.catch(() => undefined);
      server.watcher.on("all", (event, file) => {
        const at = path.resolve(file);
        if (event === "unlink") forget(at);
        onFile(at);
      });
      server.ws.on("hatchmark:ready", (data: { version?: string }, client) => {
        client.send(data.version === version() ? "hatchmark:live" : "hatchmark:reload", {});
      });
      server.middlewares.use((req, res, next) => {
        const handle = async () => {
          const url = new URL(req.url ?? "/", "http://localhost");
          const pathname = decodeURIComponent(url.pathname);
          const asset = assets.files.get(pathname.slice(1)) ?? icons.files.get(pathname.slice(1));
          if (asset) {
            const type = ASSET_TYPES[path.extname(pathname)] ?? "text/plain; charset=utf-8";
            res.writeHead(200, {
              "content-type": type,
              "cache-control": /\.[0-9a-f]{10}\.[a-z0-9]+$/.test(pathname)
                ? "public, max-age=31536000, immutable"
                : "no-cache",
            });
            res.end(asset);
            return;
          }
          await chain;
          const html = (body: string) => {
            res.writeHead(200, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(body);
          };
          const redirect = (to: string) => {
            res.writeHead(302, { location: to });
            res.end();
          };
          if (pathname === "/" || pathname === "/index.html") {
            return html(page(undefined));
          }
          const match = /^\/([^/]+(?:\/[^/]+)*?)(\/(?:index\.html)?)?$/.exec(pathname);
          const name = match?.[1];
          if (name !== undefined && (pages.has(name) || project?.dashboards.has(name))) {
            if (match?.[2] === undefined) return redirect(`/${pageHref(name)}${url.search}`);
            return html(page(name));
          }
          if (
            name !== undefined &&
            match?.[2] !== undefined &&
            (/^[\w.-]+$/.test(name) || DASHBOARD_PATH_PATTERN.test(name))
          ) {
            res.writeHead(404, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(page(name, true));
            return;
          }
          next();
        };
        handle().catch(next);
      });
    },
  };

  const outDir = path.resolve(root, config?.outDir ?? "dist");
  const { createServer } = await import("vite");
  vite = await createServer({
    root,
    configFile: false,
    envFile: false,
    publicDir: false,
    appType: "custom",
    logLevel: "silent",
    clearScreen: false,
    cacheDir: path.join(tmpdir(), "hatchmark-vite"),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      ...(options.port === undefined ? {} : { port: options.port, strictPort: true }),
      ...(options.host === undefined ? {} : { host: options.host }),
      fs: { strict: true, allow: [path.dirname(CLIENT_FILE)] },
      watch: { ignored: [`${outDir}/**`] },
    },
    plugins: [plugin],
  });
  for (const file of watched) vite.watcher.add(file);
  try {
    await vite.listen();
    await watcherReady;
  } catch (error) {
    await vite.close();
    await executor?.close();
    await staged?.close();
    if (error instanceof Error && /^Port \d+ is already in use/.test(error.message)) {
      throw Object.assign(error, { code: "EADDRINUSE" });
    }
    throw error;
  }
  const urls = [...(vite.resolvedUrls?.local ?? []), ...(vite.resolvedUrls?.network ?? [])];
  const base = urls[0] ?? `http://localhost:${options.port ?? 5173}/`;
  const only = pages.size === 1 ? [...pages.keys()][0] : undefined;
  const url = only === undefined ? base : new URL(pageHref(only), base).href;
  if (options.open) vite.openBrowser();
  const server = vite;
  return {
    server: {
      url,
      urls,
      token: server.config.webSocketToken,
      idle: async () => {
        while (timer !== undefined || pending.size > 0) {
          await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS));
        }
        await chain;
      },
      close: async () => {
        closed = true;
        clearTimeout(timer);
        for (const timeout of rechecks) clearTimeout(timeout);
        await chain;
        await server.close();
        await executor?.close();
        await staged?.close();
      },
    },
  };
}
