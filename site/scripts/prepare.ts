import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compiler, node, spec } from "hatchmark";
import { usedGeographies } from "../../packages/hatchmark/dist/geo/index.js";
import {
  DEFAULT_THEME,
  FONT_FILES,
  formatValue,
  pageHead,
  renderFragment,
} from "../../packages/hatchmark/dist/render/index.js";
import {
  galleryEntries,
  galleryHead,
} from "../../packages/preview/dist/lib/hatchmark/gallery/entries.js";
import { HERO, TILES } from "../src/showcase.ts";

const SITE = dirname(dirname(fileURLToPath(import.meta.url)));
const PROJECT = join(SITE, "showcase");
const HATCHMARK = join(SITE, "..", "packages", "hatchmark");
const OUT = join(SITE, "public", "showcase");
const PREVIEWS = join(SITE, "public", "previews");
const ASSETS = "_hatchmark";
const PUBLIC = join(SITE, "public");
const BRAND = join(SITE, "..", "assets", "brand");

mkdirSync(PUBLIC, { recursive: true });
for (const icon of ["favicon.svg", "favicon.ico", "apple-touch-icon-180.png"]) {
  copyFileSync(join(BRAND, icon), join(PUBLIC, icon));
}

execFileSync(process.execPath, [join(PROJECT, "generate.ts")], { stdio: "inherit" });

rmSync(OUT, { recursive: true, force: true });
execFileSync(
  process.execPath,
  [
    join(HATCHMARK, "dist", "cli", "bin.js"),
    "build",
    "--cwd",
    PROJECT,
    "--out",
    join(OUT, "pages"),
    "--no-cache",
    "--json",
  ],
  { stdio: ["ignore", "ignore", "inherit"] },
);

mkdirSync(join(OUT, ASSETS), { recursive: true });
for (const font of FONT_FILES) {
  copyFileSync(join(HATCHMARK, "assets", "fonts", font.file), join(OUT, ASSETS, font.file));
}
copyFileSync(join(HATCHMARK, "assets", "fonts", "OFL.txt"), join(OUT, ASSETS, "OFL.txt"));
copyFileSync(
  join(HATCHMARK, "assets", "runtime", "hatchmark.js"),
  join(OUT, ASSETS, "hatchmark.js"),
);

const head = pageHead(
  {
    runtime: `../${ASSETS}/hatchmark.js`,
    fonts: Object.fromEntries(FONT_FILES.map((f) => [f.file, `../${ASSETS}/${f.file}`])),
  },
  DEFAULT_THEME,
  { maps: true },
);

const { project } = await spec.loadProject(node.nodeProjectHost(PROJECT));
if (project?.config.spec === undefined) throw new Error(`${PROJECT} is not a Hatchmark project`);
const executor = await node.createDuckDbExecutor({ root: PROJECT, config: project.config.spec });
mkdirSync(join(OUT, "tiles"), { recursive: true });
try {
  for (const tile of TILES) {
    const { data, diagnostics } = await compiler.runDashboard(project, tile.dashboard, executor);
    const problems = diagnostics.filter((d) => d.severity === "error" || d.severity === "warning");
    if (data === undefined || problems.length > 0) {
      throw new Error(`${tile.dashboard}: ${JSON.stringify(problems, null, 2)}`);
    }
    const body = renderFragment(data, DEFAULT_THEME, usedGeographies(data.blocks));
    writeFileSync(
      join(OUT, "tiles", `${tile.dashboard}.html`),
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${data.title}</title>
${head}
<style>html,body,.hm-root{margin:0;background:transparent}.hm-page{padding:0}</style>
</head>
<body>${body}</body>
</html>
`,
    );
  }
  const { data } = await compiler.runDashboard(project, HERO, executor);
  const revenue = data?.blocks.find((b) => b.type === "kpi" && b.metric === "revenue");
  if (data === undefined || revenue?.type !== "kpi" || revenue.current === undefined) {
    throw new Error(`${HERO} has no revenue KPI`);
  }
  const month = new Intl.DateTimeFormat(data.locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${revenue.current.start}T00:00:00Z`));
  writeFileSync(
    join(OUT, "facts.json"),
    `${JSON.stringify({
      revenue: formatValue(revenue.value, data.metrics.revenue, data.locale, "headline"),
      period: month,
    })}\n`,
  );
} finally {
  await executor.close();
}

const PREVIEW_STYLE = `<style>html,body,.hm-root{margin:0;background:transparent}body{padding:2px}.hm-page{padding:0}figure{margin:0 0 24px}figcaption{margin:0 0 8px;font:500 13px/18px var(--hm-font,system-ui);color:var(--hm-text-muted,#525252)}</style>
<script>new ResizeObserver(()=>parent.postMessage({hatchmarkPreview:location.pathname,height:document.documentElement.scrollHeight},"*")).observe(document.documentElement)</script>`;

rmSync(PREVIEWS, { recursive: true, force: true });
const previewHead = galleryHead(`../../showcase/${ASSETS}/`);
const byComponent = Map.groupBy(galleryEntries(), (entry) => entry.component);
for (const [component, list] of byComponent) {
  const figures = list
    .map((entry) => `<figure><figcaption>${entry.title}</figcaption>${entry.html}</figure>`)
    .join("\n");
  mkdirSync(join(PREVIEWS, component), { recursive: true });
  writeFileSync(
    join(PREVIEWS, component, "index.html"),
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${component} previews</title>
${previewHead}
${PREVIEW_STYLE}
</head>
<body>${figures}</body>
</html>
`,
  );
}
