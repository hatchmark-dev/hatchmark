import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { packageRoot } from "../../hatchmark/src/cli/package-root.js";
import { crossfilterProject } from "./crossfilter.js";
import { entries, head, themes } from "./entries.js";
import { funnelProject } from "./funnels.js";
import { layoutProject } from "./layouts.js";
import { navProject } from "./nav.js";
import { type BuildInfo, type Example, PREVIEW_PALETTES, renderSite } from "./page.js";
import { pagesProject } from "./pages.js";
import { periodProject } from "./periods.js";
import { segmentProject } from "./segments.js";
import { selectProject } from "./selects.js";
import { titleProject } from "./titles.js";

const PACKAGES = dirname(
  await packageRoot(dirname(fileURLToPath(import.meta.url)), "@hatchmark/preview"),
);
const DIST = join(PACKAGES, "preview", "dist");
const HATCHMARK = join(PACKAGES, "hatchmark");
const BRAND = join(PACKAGES, "..", "assets", "brand");
const EXAMPLES = join(PACKAGES, "..", "examples");

export function buildInfo(env: Readonly<Record<string, string | undefined>>): BuildInfo {
  const pr = Number(env.PREVIEW_PR);
  return {
    ...(Number.isInteger(pr) && pr > 0 ? { pr } : {}),
    ...(env.PREVIEW_SHA ? { sha: env.PREVIEW_SHA } : {}),
  };
}

function write(dir: string, files: Map<string, string>): void {
  rmSync(dir, { recursive: true, force: true });
  for (const [path, content] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

function exampleProjects(): Example[] {
  if (!existsSync(EXAMPLES)) return [];
  return readdirSync(EXAMPLES, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(EXAMPLES, entry.name, "hatchmark.yaml")),
    )
    .map(({ name: slug }) => {
      const root = join(EXAMPLES, slug);
      const project = parse(readFileSync(join(root, "hatchmark.yaml"), "utf8"));
      const dashboards = readdirSync(join(root, project.dashboardsDir ?? "dashboards")).filter(
        (file) => file.endsWith(".yaml"),
      );
      const [file] = dashboards;
      if (file === undefined || dashboards.length !== 1)
        throw new Error(
          `example ${slug} must have exactly one dashboard, found ${dashboards.length}`,
        );
      const dashboard = parse(
        readFileSync(join(root, project.dashboardsDir ?? "dashboards", file), "utf8"),
      );
      return {
        slug,
        company: project.name,
        title: dashboard.title,
        description: dashboard.description ?? "",
        path: `examples/${slug}/${basename(file, ".yaml")}/`,
      };
    });
}

const examples = exampleProjects();
const site = join(DIST, "site");
write(site, renderSite({ entries, head, themes, examples, build: buildInfo(process.env) }));
writeFileSync(
  join(site, "_headers"),
  ["woff2", "js"]
    .map(
      (ext) =>
        `/:site/_hatchmark/*.${ext}\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n`,
    )
    .join("\n"),
);
cpSync(join(HATCHMARK, "assets", "fonts"), join(site, "_hatchmark"), { recursive: true });
for (const icon of [
  "favicon.svg",
  "favicon.ico",
  "favicon-16.png",
  "favicon-32.png",
  "apple-touch-icon-180.png",
]) {
  copyFileSync(join(BRAND, icon), join(site, icon));
}
mkdirSync(join(site, "_brand"));
for (const scheme of ["light", "dark"]) {
  const mark = `hatchmark-mark-${scheme}.svg`;
  copyFileSync(join(BRAND, mark), join(site, "_brand", mark));
}
copyFileSync(
  join(HATCHMARK, "assets", "runtime", "hatchmark.js"),
  join(site, "_hatchmark", "hatchmark.js"),
);
const BUILT_AT = Date.parse("2026-11-01T06:00:00Z");
function buildDashboards(cwd: string, out: string): void {
  const report = JSON.parse(
    execFileSync(
      process.execPath,
      [
        join(HATCHMARK, "dist", "cli", "bin.js"),
        "build",
        "--cwd",
        cwd,
        "--out",
        out,
        "--no-cache",
        "--json",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ),
  );
  if (!report.ok) throw new Error(`hatchmark build failed: ${JSON.stringify(report.diagnostics)}`);
}
const example = join(HATCHMARK, "examples", "global-sales");
buildDashboards(example, join(site, "dashboard"));
for (const { slug } of examples) {
  buildDashboards(join(EXAMPLES, slug), join(site, "examples", slug));
}
function buildServed(out: string): string {
  const copy = mkdtempSync(join(tmpdir(), "hatchmark-preview-served-"));
  try {
    cpSync(example, copy, {
      recursive: true,
      filter: (path) => !path.includes(join(example, "dist")),
    });
    const report = JSON.parse(
      execFileSync(
        process.execPath,
        [join(HATCHMARK, "dist", "cli", "serve-build.js"), copy, out],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "inherit"],
        },
      ),
    );
    if (!report.ok)
      throw new Error(`hatchmark build failed: ${JSON.stringify(report.diagnostics)}`);
    return report.build;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
const hours = (n: number) => new Date(BUILT_AT + n * 3_600_000).toISOString();
for (const [name, staleAt, lastRun, newer] of [
  ["freshness-stale", hours(26), { at: hours(0), ok: true }, false],
  ["freshness-failed", hours(26), { at: hours(24), ok: false }, false],
  ["freshness-newer", hours(26 + 24 * 365 * 10), { at: hours(1), ok: true }, true],
] as const) {
  const build = buildServed(join(site, name));
  writeFileSync(
    join(site, name, "_hatchmark", "status.json"),
    `${JSON.stringify({ format_version: "1", updated_at: hours(newer ? 1 : 0), stale_at: staleAt, last_run: lastRun, build: newer ? "000000000000" : build }, null, 2)}\n`,
  );
}
for (const [locale, week] of [
  ["de-DE", "monday"],
  ["ja-JP", "sunday"],
]) {
  const copy = mkdtempSync(join(tmpdir(), `hatchmark-preview-${locale}-`));
  try {
    cpSync(example, copy, {
      recursive: true,
      filter: (path) => !path.includes(join(example, "dist")),
    });
    const config = join(copy, "hatchmark.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8")
        .replace(/^locale: .*$/m, `locale: ${locale}`)
        .replace(/^ {2}week: .*$/m, `  week: ${week}`),
    );
    buildDashboards(copy, join(site, `dashboard-${locale}`));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
const SAMPLE_LOGO =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#5b6b80"/><path d="M6 17V12M10.67 17V8M15.33 17V10M18 7l-3 3" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>';
for (const palette of PREVIEW_PALETTES) {
  const copy = mkdtempSync(join(tmpdir(), `hatchmark-preview-palette-${palette}-`));
  try {
    cpSync(example, copy, {
      recursive: true,
      filter: (path) => !path.includes(join(example, "dist")),
    });
    mkdirSync(join(copy, "assets"), { recursive: true });
    writeFileSync(join(copy, "assets", "logo.svg"), SAMPLE_LOGO);
    const config = join(copy, "hatchmark.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /^theme: .*$/m,
        (line) => `${line}
palette: ${palette}
brand:
  logo: assets/logo.svg`,
      ),
    );
    buildDashboards(copy, join(site, `dashboard-palette-${palette}`));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
for (const { name } of themes) {
  const copy = mkdtempSync(join(tmpdir(), `hatchmark-preview-theme-${name}-`));
  try {
    cpSync(example, copy, {
      recursive: true,
      filter: (path) => !path.includes(join(example, "dist")),
    });
    const config = join(copy, "hatchmark.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace(/^theme: .*$/m, `theme: ${name}`));
    buildDashboards(copy, join(site, `dashboard-theme-${name}`));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
const periods = periodProject(example);
try {
  buildDashboards(periods, join(site, "periods"));
} finally {
  rmSync(periods, { recursive: true, force: true });
}
const layouts = layoutProject();
try {
  buildDashboards(layouts, join(site, "layouts"));
} finally {
  rmSync(layouts, { recursive: true, force: true });
}
const segments = segmentProject(example);
try {
  buildDashboards(segments, join(site, "segments"));
} finally {
  rmSync(segments, { recursive: true, force: true });
}
const nav = navProject(example);
try {
  buildDashboards(nav, join(site, "nav"));
} finally {
  rmSync(nav, { recursive: true, force: true });
}
const selects = selectProject(example);
try {
  buildDashboards(selects, join(site, "selects"));
} finally {
  rmSync(selects, { recursive: true, force: true });
}
const titled = titleProject(example);
try {
  buildDashboards(titled, join(site, "titles"));
} finally {
  rmSync(titled, { recursive: true, force: true });
}
const crossfilter = crossfilterProject(example);
try {
  buildDashboards(crossfilter, join(site, "crossfilter"));
} finally {
  rmSync(crossfilter, { recursive: true, force: true });
}
const funnels = funnelProject();
try {
  buildDashboards(funnels, join(site, "funnels"));
} finally {
  rmSync(funnels, { recursive: true, force: true });
}
const linked = pagesProject(example);
try {
  buildDashboards(linked, join(site, "pages"));
} finally {
  rmSync(linked, { recursive: true, force: true });
}
console.log(
  `Preview site written to ${site}: ${entries.length} gallery entries, ${examples.length} example projects and the example dashboard in en-US, de-DE and ja-JP, in ${PREVIEW_PALETTES.length} palettes and in ${themes.length + 1} themes.`,
);
