import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE = "packages/hatchmark/docs";
const CONFIG = "docs/docs.json";
const OUT = "dist/docs-site";
const REPO_BLOB = "https://github.com/hatchmark-dev/hatchmark/blob/main/";
const PREVIEW = "https://components.hatchmark.dev";
const ASSETS: Record<string, string> = {
  "assets/brand/hatchmark-mark-light.svg": "logo/hatchmark-mark-light.svg",
  "assets/brand/hatchmark-mark-dark.svg": "logo/hatchmark-mark-dark.svg",
  "assets/brand/favicon.svg": "favicon.svg",
};

const PAGES: Record<string, { sidebarTitle?: string; description: string }> = {
  "agent-setup.md": {
    sidebarTitle: "Set up with an agent",
    description:
      "The steps a coding agent follows to set up Hatchmark for a user: install the CLI, create or reuse a project, connect one data source and build a first checked page.",
  },
  "concepts.md": {
    sidebarTitle: "How Hatchmark works",
    description:
      "A Hatchmark project is a folder of YAML files. The CLI checks them, runs the queries and writes dashboards as static HTML pages.",
  },
  "build-a-dashboard.md": {
    sidebarTitle: "Build a dashboard",
    description: "Turn the sample project into a page of your own, step by step.",
  },
  "benchmark.md": {
    sidebarTitle: "Benchmark",
    description:
      "How long a reader waits for the same dashboard in Hatchmark, Evidence, Metabase and Apache Superset on a phone, a laptop and a desktop: the method, the timing medians and load bytes, and how to rerun it.",
  },
  "build.md": {
    sidebarTitle: "Build",
    description:
      "Turn a Hatchmark project into static HTML with hatchmark build: what it checks and runs, the files it writes, its JSON result, the build cache and exit codes.",
  },
  "cli.md": {
    sidebarTitle: "CLI",
    description:
      "Every hatchmark command and its options: init, check, data, build, render, dev, docs, schema, explain, mcp, skills, suggest and telemetry, plus output modes, global options and exit codes.",
  },
  "components/bar.md": {
    description: "A metric by category or by time bucket, as vertical or horizontal bars.",
  },
  "components/facet.md": {
    sidebarTitle: "Small multiples",
    description:
      "The facet field repeats a line, area or bar chart once per value of a column, as a grid of panels on one shared scale, with the rest folded into an Other panel.",
  },
  "components/groups.md": {
    description:
      "Series groups mark which series of a chart belong together, such as actual, target and forecast, so they share one hue and step through its lightness.",
  },
  "components/bar-list.md": {
    sidebarTitle: "Bar list",
    description:
      "The bar_list block ranks categories by one metric, each row with its rank, name, a bar and the value, highest first or lowest first, with a limit.",
  },
  "components/cohort.md": {
    description:
      "The cohort block groups customers or accounts by the first period they appear in and shows the share each cohort keeps in every later period, with partial periods marked.",
  },
  "components/kpi.md": {
    description: "A headline number with its change against the previous period.",
  },
  "components/line.md": {
    description:
      "The line block shows one or more metrics over time by day, week, month, quarter or year, split by a column, as lines or areas, with incomplete periods marked.",
  },
  "components/layout.md": {
    sidebarTitle: "Group",
    description:
      "The group block lays out blocks in a row or a column inside one grid cell, in one card or as separate cards, such as a rail of KPIs beside a map or a headline card.",
  },
  "components/map.md": {
    description:
      "The map block fills US states or countries by one metric in colour classes, with a ranked bar list of the same values beside it and forgiving region matching.",
  },
  "components/pie.md": {
    description:
      "The pie and donut blocks show how one total splits into a few parts, each slice a category's share, with the donut stating the total in its centre.",
  },
  "components/scatter.md": {
    description:
      "The scatter block plots two metrics per category as points on a horizontal and a vertical axis, with an optional third metric as the point area for bubbles.",
  },
  "components/stacked.md": {
    sidebarTitle: "Stacked",
    description:
      "Stacked bar and area charts show a total and each part of it; stack: percent stacks every bar or time bucket to 100% so each part reads as a share.",
  },
  "components/waterfall.md": {
    sidebarTitle: "Waterfall",
    description:
      "The waterfall block bridges a point-in-time metric such as ARR from the start of the period to its end, one bar per change, with both ends read from the data and any gap shown as Unexplained.",
  },
  "components/text.md": {
    description:
      "The text block puts notes or a headline sentence between the charts, with metric values that come from the same queries and formats as the KPIs on the page.",
  },
  "components/table.md": {
    description:
      "The table block shows metrics by one to three columns with a total row. Readers sort by any column and download the rows as CSV, and long tables scroll.",
  },
  "dashboards.md": {
    sidebarTitle: "Dashboards",
    description:
      "Every field of a dashboard file: the period, the blocks and the filters readers change.",
  },
  "diagnostics.md": {
    description:
      "The diagnostic format every Hatchmark check uses: the human form for terminals, the versioned JSON form for agents and tools, fixes and YAML syntax rules.",
  },
  "geo.md": {
    description:
      "The built-in geographies behind Hatchmark maps (US states and counties, world countries, and the states, provinces and regions of nine countries): boundary sources, region ids, projections, disputed areas and row matching.",
  },
  "metrics.md": {
    sidebarTitle: "Metrics",
    description:
      "Define each metric once in its own file and reuse it on every dashboard: aggregate, ratio and SQL metrics, metric filters, targets and number formats.",
  },
  "numbers.md": {
    sidebarTitle: "Numbers",
    description:
      "How Hatchmark computes every number on a page: time windows, snapshots, filters, groups, totals and empty values, precision, query plans and file reading.",
  },
  "production.md": {
    sidebarTitle: "Production",
    description:
      "Run hatchmark serve in Docker inside your network: it rebuilds the dashboards on a schedule, serves the last good build, flags stale data and reports failures.",
  },
  "project.md": {
    sidebarTitle: "Project file",
    description:
      "Configure hatchmark.yaml at the project root: directories, the locale, currency and time zone for numbers and dates, data sources, and a minimal start.",
  },
  "quickstart.md": {
    description: "Build a first dashboard from sample data in five commands.",
  },
  "render.md": {
    sidebarTitle: "Render to PNG or PDF",
    description:
      "Turn a dashboard or one of its blocks into a PNG, or a whole dashboard into a PDF report, with hatchmark render: options, the JSON result, the browser and accuracy.",
  },
  "reports.md": {
    sidebarTitle: "Reports",
    description:
      "Write a report in Markdown: frontmatter with the period and paper, prose with metric references, dashboard blocks in fences, and page breaks, printed as a PDF.",
  },
  "suggest.md": {
    sidebarTitle: "Suggestions",
    description:
      "What hatchmark suggest sends to the Hatchmark team with a feature suggestion, field by field, what it never sends, and how each response is handled.",
  },
  "telemetry.md": {
    sidebarTitle: "Telemetry",
    description:
      "The anonymous usage events the hatchmark CLI records and sends at most once an hour, field by field, and every way to turn them off.",
  },
  "theme.md": {
    description:
      "The West Coast theme every dashboard renders with: eight categorical series colors for light and dark, series groups that share a hue, curated palettes, the brand logo and block heights.",
  },
};

interface Doc {
  source: string;
  route: string;
  title: string;
  fields: [string, string][];
  lines: string[];
}

const posix = path.posix;
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

function navigationPages(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(navigationPages);
  if (node !== null && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) =>
      ["pages", "groups", "tabs"].includes(key) ? navigationPages(value) : [],
    );
  }
  return [];
}

function listFiles(dir: string, keep: (file: string) => boolean): string[] {
  if (!existsSync(path.join(ROOT, dir))) return [];
  return readdirSync(path.join(ROOT, dir), { recursive: true })
    .map((f) => String(f).split(path.sep).join("/"))
    .filter(keep)
    .sort();
}

function load(source: string, route: string): Doc {
  const meta = PAGES[source];
  if (meta === undefined) throw new Error(`add a description for ${source} to PAGES`);
  const lines = read(posix.join(SOURCE, source)).split("\n");
  const heading = /^# (.+)$/.exec(lines[0] ?? "");
  if (heading === null) throw new Error(`${source} must start with a # heading`);
  const title = heading[1] ?? "";
  const fields = Object.entries({ title, ...meta }).filter(
    (field): field is [string, string] => field[1] !== undefined,
  );
  const body = lines.slice(1);
  const lead = body.join("\n").replace(/^\n+/, "").split("\n\n")[0] ?? "";
  const repeatsDescription = lead.replace(/\s+/g, " ").trim() === meta.description;
  return {
    source,
    route,
    title: meta.sidebarTitle ?? title,
    fields,
    lines: repeatsDescription
      ? body.join("\n").replace(/^\n+/, "").slice(lead.length).split("\n")
      : body,
  };
}

function catalogue(pages: string[]): Map<string, Doc> {
  const sources = listFiles(SOURCE, (f) => f.endsWith(".md") && f !== "README.md");
  const docs = new Map<string, Doc>();
  for (const page of pages) {
    const source = page.startsWith("components/") ? `${page}.md` : `${posix.basename(page)}.md`;
    if (!sources.includes(source)) continue;
    if (docs.has(source)) throw new Error(`${source} appears twice in docs.json navigation`);
    docs.set(source, load(source, `/${page}`));
  }
  const missing = sources.filter((s) => !docs.has(s));
  if (missing.length > 0) {
    throw new Error(`add these package docs to docs/docs.json navigation: ${missing.join(", ")}`);
  }
  return docs;
}

function link(
  target: string,
  from: string,
  docs: Map<string, Doc>,
): { href: string; title?: string } {
  if (/^[a-z]+:/.test(target) || target.startsWith("#")) return { href: target };
  const [file = "", anchor] = target.split("#", 2);
  const hash = anchor === undefined ? "" : `#${anchor.replace(/-{2,}/g, "-")}`;
  const resolved = posix.normalize(posix.join(posix.dirname(from), file)).replace(/\/$/, "");
  const doc =
    docs.get(resolved) ?? [...docs.values()].find((d) => d.source.startsWith(`${resolved}/`));
  if (doc !== undefined) return { href: `${doc.route}${hash}`, title: doc.title };
  const repoPath = posix.join(SOURCE, resolved);
  if (existsSync(path.join(ROOT, repoPath))) return { href: `${REPO_BLOB}${repoPath}${hash}` };
  throw new Error(`${from}: link target ${target} does not exist`);
}

function prose(text: string, from: string, docs: Map<string, Doc>): string {
  return text
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_, label: string, target: string) => {
              const { href, title } = link(target, from, docs);
              const fileLabel = /^[\w/.-]+\.md(#[\w-]*)?$|^[\w-]+\/$/.test(label);
              return `[${fileLabel && title !== undefined ? title : label}](${href})`;
            })
            .replace(/[{}]/g, "\\$&")
            .replace(/</g, "&lt;"),
    )
    .join("");
}

function preview(component: string): string {
  const frame = (theme: string, visibility: string) =>
    `<iframe src="${PREVIEW}/components/${component}/?embed&theme=${theme}" title="Live preview of the ${component} component" loading="lazy" className="${visibility} w-full rounded-md border border-gray-950/10 dark:border-white/10" style={{ height: "560px" }} />`;
  return [
    frame("light", "block dark:hidden"),
    frame("dark", "hidden dark:block"),
    "",
    `The preview above is the live component gallery. [Open it full size](${PREVIEW}/#/${component}) to switch between desktop and phone widths.`,
  ].join("\n");
}

function page(doc: Doc, docs: Map<string, Doc>): string {
  const component = doc.source.startsWith("components/") ? posix.basename(doc.source, ".md") : null;
  const out: string[] = [];
  let text: string[] = [];
  let fence: string | null = null;
  let previewed = false;
  const flush = () => {
    if (text.length > 0) out.push(prose(text.join("\n"), doc.source, docs));
    text = [];
  };
  for (const line of doc.lines) {
    const marker = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence === null && marker !== null) {
      flush();
      fence = marker[2] ?? "";
      out.push(marker[3]?.trim() ? line : `${marker[1]}${fence}text`);
    } else if (fence === null) {
      text.push(line);
    } else {
      out.push(line);
      if (marker?.[2] === fence && marker[3]?.trim() === "") {
        fence = null;
        if (component !== null && !previewed) {
          previewed = true;
          out.push("", preview(component));
        }
      }
    }
  }
  flush();
  if (component !== null && !previewed)
    throw new Error(`${doc.source} needs an example to preview`);
  const head = doc.fields.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
  return `---\n${head}\n---\n\n${out.join("\n").replace(/^\n+/, "")}`;
}

const config = read(CONFIG);
const pages = navigationPages((JSON.parse(config) as { navigation: unknown }).navigation);
const docs = catalogue(pages);
const files = new Map<string, string>([["docs.json", config]]);
for (const doc of docs.values()) files.set(`${doc.route.slice(1)}.mdx`, page(doc, docs));
for (const [from, to] of Object.entries(ASSETS)) files.set(to, read(from));

const unsourced = pages.filter((p) => !files.has(`${p}.mdx`));
if (unsourced.length > 0) {
  console.error(`${CONFIG} lists pages with no package doc: ${unsourced.join(", ")}`);
  process.exit(1);
}
rmSync(path.join(ROOT, OUT), { recursive: true, force: true });
for (const [file, content] of files) {
  const target = path.join(ROOT, OUT, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}
console.log(`wrote ${files.size} files to ${OUT}/`);
