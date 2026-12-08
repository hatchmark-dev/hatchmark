import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { componentShapeError } from "./docs-shape.ts";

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
  "get-started/agent-setup.md": {
    sidebarTitle: "Set up with an agent",
    description:
      "The steps a coding agent follows to set up Hatchmark for a user: install the CLI, create or reuse a project, connect one data source and build a first checked page.",
  },
  "get-started/concepts.md": {
    sidebarTitle: "How Hatchmark works",
    description:
      "A Hatchmark project is a folder of YAML files. The CLI checks them, runs the queries and writes dashboards as static HTML pages.",
  },
  "guides/build-a-dashboard.md": {
    sidebarTitle: "Build a dashboard",
    description: "Turn the sample project into a page of your own, step by step.",
  },
  "performance/benchmark.md": {
    sidebarTitle: "Benchmark",
    description:
      "How long a reader waits for the same dashboard in Hatchmark, Evidence, Metabase and Apache Superset on a phone, a laptop and a desktop, and how well coding agents do common dashboard tasks with Hatchmark: the methods, the results and how to rerun them.",
  },
  "reference/build.md": {
    sidebarTitle: "Build",
    description:
      "Turn a Hatchmark project into static HTML with hatchmark build: what it checks and runs, the files it writes, its JSON result, the build cache and exit codes.",
  },
  "reference/cli.md": {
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
      "facet repeats a line, area or bar chart once per value of a column, as a grid of small panels on one shared scale, so the panels compare at a glance.",
  },
  "components/groups.md": {
    description:
      "groups marks which series of a chart belong together, such as actual, target and forecast. A group's series share one hue and step through its lightness, in the order you list them.",
  },
  "components/bar-list.md": {
    sidebarTitle: "Bar list",
    description: "Ranks categories by one metric, each row with its rank, name, bar and value.",
  },
  "components/cohort.md": {
    description:
      "Follows who you won and how many stay: entities grouped by the period they first appear in, with the share of each group still active in every period after.",
  },
  "components/kpi.md": {
    description: "A headline number with its change against the previous period.",
  },
  "components/line.md": {
    description: "A metric over time, as lines or filled areas.",
  },
  "components/layout.md": {
    sidebarTitle: "Group",
    description:
      "Lays out blocks together in one grid cell, in a row or a column, in one card or as separate cards. Use it for a rail of KPIs beside a map, or a headline card.",
  },
  "components/map.md": {
    description:
      "One metric per region, as a filled map or as circles, with a ranked bar list of the same values beside it. Regions are US states, US counties, countries, or the divisions of nine countries.",
  },
  "components/pie.md": {
    description: "How one total splits into a few parts. A donut states the total in its centre.",
  },
  "components/scatter.md": {
    description:
      "Two metrics per category as points, with an optional third as the point's area (a bubble chart).",
  },
  "components/stacked.md": {
    sidebarTitle: "Stacked",
    description:
      "Bar and area charts that stack their series, so each stack shows a total and its parts. stack: percent stacks them to 100%, so each part reads as a share.",
  },
  "components/waterfall.md": {
    sidebarTitle: "Waterfall",
    description:
      "How a balance got from its start to its end: ARR at the start of the year, the new, expansion, contraction and churned ARR that moved it, and ARR at the end.",
  },
  "components/funnel.md": {
    sidebarTitle: "Funnel",
    description:
      "The funnel block counts what reaches each step of a path, such as sessions to orders, with the share of each step that reaches the next and of the first step that reaches the last.",
  },
  "components/heatmap.md": {
    sidebarTitle: "Heatmap",
    description:
      "The heatmap block shades a grid of one column's values by another's, such as orders by weekday and hour, by a metric or by a category column.",
  },
  "components/text.md": {
    description:
      "Notes or a headline sentence between the charts. Its numbers come from the same queries as the rest of the page, so the prose and the charts never disagree.",
  },
  "components/table.md": {
    description:
      "Metrics by one to three columns, with a total row. Readers sort by any column and download the rows as CSV.",
  },
  "reference/dashboards.md": {
    sidebarTitle: "Dashboards",
    description:
      "Every field of a dashboard file: the period, the blocks and the filters readers change.",
  },
  "reference/diagnostics.md": {
    description:
      "The diagnostic format every Hatchmark check uses: the human form for terminals, the versioned JSON form for agents and tools, fixes and YAML syntax rules.",
  },
  "reference/geo.md": {
    description:
      "The built-in geographies behind Hatchmark maps (US states and counties, world countries, and the states, provinces and regions of nine countries): boundary sources, region ids, projections, disputed areas and row matching.",
  },
  "reference/metrics.md": {
    sidebarTitle: "Metrics",
    description:
      "Define each metric once in its own file and reuse it on every dashboard: aggregate, ratio and SQL metrics, metric filters, targets and number formats.",
  },
  "reference/numbers.md": {
    sidebarTitle: "Numbers",
    description:
      "How Hatchmark computes every number on a page: time windows, snapshots, filters, groups, totals and empty values, precision, query plans and file reading.",
  },
  "guides/github-action.md": {
    sidebarTitle: "GitHub Action",
    description:
      "Check and build Hatchmark dashboards on every pull request, with annotations on the lines at fault and a comment showing each changed chart before and after.",
  },
  "guides/production.md": {
    sidebarTitle: "Production",
    description:
      "Run hatchmark serve in Docker inside your network: it rebuilds the dashboards on a schedule, serves the last good build, flags stale data and reports failures.",
  },
  "guides/embed.md": {
    sidebarTitle: "Embed charts",
    description:
      "Show a dashboard's charts in your own page, React or Next.js app, drawn as the dashboard draws them, with picks that filter the other charts.",
  },
  "reference/project.md": {
    sidebarTitle: "Project file",
    description:
      "Configure hatchmark.yaml at the project root: directories, the locale, currency and time zone for numbers and dates, navigation, and a minimal start.",
  },
  "reference/sources.md": {
    sidebarTitle: "Data sources",
    description:
      "Every source type and option: CSV, Parquet and JSON files, DuckDB and SQLite files, cloud storage, PostgreSQL, MySQL, SQL Server, BigQuery and PostHog.",
  },
  "guides/publish.md": {
    description:
      "Build the dashboards into static pages, publish them behind your own access control, and rebuild when the data changes.",
  },
  "guides/export.md": {
    description:
      "Render one chart as a PNG for a chat or a slide, or a whole dashboard as a PDF for email or the record.",
  },
  "guides/define-metrics.md": {
    description:
      "Define an amount, a count and a rate as metrics, check their values with hatchmark query, and pin them with a test.",
  },
  "guides/posthog.md": {
    sidebarTitle: "PostHog",
    description:
      "Chart PostHog events: a HogQL query that aggregates them, a personal API key with Query Read, metrics on the result, and the limits of PostHog's query API.",
  },
  "guides/stripe.md": {
    sidebarTitle: "Stripe",
    description:
      "MRR, churn and net revenue from a Stripe account: a restricted read-only key, the synced tables, an incremental sync, and exactly how MRR handles discounts, prorations, trials and currencies.",
  },
  "guides/dlt.md": {
    sidebarTitle: "Other tools with dlt",
    description:
      "Load data from SaaS tools such as Stripe, HubSpot or GitHub into a DuckDB file or Parquet files with dlt, read it as a source, and refresh it before every build.",
  },
  "guides/connect-your-data.md": {
    description:
      "Add a source to hatchmark.yaml, look at its columns, and check that metrics read it, from a CSV file or a database.",
  },
  "get-started/quickstart.md": {
    description: "Build a first dashboard from sample data in five commands.",
  },
  "reference/render.md": {
    sidebarTitle: "Render to PNG or PDF",
    description:
      "Turn a dashboard or one of its blocks into a PNG, or a whole dashboard into a PDF report, with hatchmark render: options, the JSON result, the browser and accuracy.",
  },
  "reference/api.md": {
    sidebarTitle: "Serve API",
    description:
      "The read-only JSON API hatchmark serve answers: routes, filter parameters, the block payload, draw lists, caching, other origins and errors.",
  },
  "reference/embed.md": {
    sidebarTitle: "Embedding",
    description:
      "The <hatchmark-chart> and <hatchmark-scope> elements, the @hatchmark/react components and hooks, and drawing a chart on any JavaScript server.",
  },
  "guides/reports.md": {
    sidebarTitle: "Reports",
    description:
      "Write a report in Markdown: frontmatter with the period and paper, prose with metric references, dashboard blocks in fences, and page breaks, printed as a PDF.",
  },
  "reference/suggest.md": {
    sidebarTitle: "Suggestions",
    description:
      "What hatchmark suggest sends to the Hatchmark team with a feature suggestion, field by field, what it never sends, and how each response is handled.",
  },
  "reference/telemetry.md": {
    sidebarTitle: "Telemetry",
    description:
      "The anonymous usage events the hatchmark CLI records and sends at most once an hour, field by field, and every way to turn them off.",
  },
  "guides/theme.md": {
    description:
      "The theme every dashboard renders with: eight categorical series colors for light and dark, series groups that share a hue, curated palettes, the brand logo and block heights.",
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
  const shapeError = source.startsWith("components/")
    ? componentShapeError(source, lines.join("\n"))
    : null;
  if (shapeError !== null) throw new Error(shapeError);
  const title = heading[1] ?? "";
  const fields = Object.entries({ title, ...meta }).filter(
    (field): field is [string, string] => field[1] !== undefined,
  );
  const body = lines.slice(1);
  const lead = body.join("\n").replace(/^\n+/, "").split("\n\n")[0] ?? "";
  const repeatsDescription =
    lead.replace(/\s+/g, " ").replace(/`/g, "").trim() === meta.description;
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
    const source = `${page}.md`;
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
