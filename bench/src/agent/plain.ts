import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseOrders } from "./orders.ts";
import { gradePage, type PageGrade } from "./page.ts";
import type { TaskGrade } from "./tasks.ts";

export const PLAIN_PROMPTS: Record<string, string> = {
  setup: "Build a page of our weekly revenue from the warehouse that I can open in a browser.",
  "refund-kpi":
    "Add a KPI for the refund rate, refunded orders as a share of all orders, to the overview page.",
  "channel-bars":
    "Add a bar chart of revenue by channel to the overview page, largest channel first.",
  "country-table":
    "Add a table of the 10 countries with the most revenue to the overview page, with their revenue, paid orders and paying customers.",
  "region-filter": "Let readers of the overview page filter it by region.",
  "fix-check":
    "npm run build reports errors in this project. Fix them so the overview page builds, without changing what the metrics measure.",
};

export const NO_APPS = "Don't open apps or windows on this computer; headless tools are fine.";

export function plainContext(dir: string): string {
  return `Work in ${dir}. Edit the files there as you need, and use whatever tools and libraries you like, except Hatchmark. ${NO_APPS}`;
}

export const PLAIN_PACKAGE = `${JSON.stringify(
  {
    name: "store-overview",
    private: true,
    type: "module",
    scripts: { build: "node build.mjs" },
    dependencies: { "chart.js": "4.6.2" },
  },
  null,
  2,
)}\n`;

export const PLAIN_BUILD = `import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const config = { source: "data/orders.csv", outDir: "dist" };

const metrics = {
  revenue: {
    label: "Revenue",
    aggregate: "sum",
    column: "amount",
    where: { status: "paid" },
    format: "currency",
  },
  orders: { label: "Orders", aggregate: "count", where: { status: "paid" }, format: "number" },
};

const page = {
  title: "Store overview",
  blocks: [
    { type: "kpi", metric: "revenue" },
    { type: "kpi", metric: "orders" },
    { type: "line", title: "Revenue by month", metric: "revenue", grain: "month" },
  ],
};

function readRows(file) {
  if (!existsSync(file)) throw new Error(\`source file not found: \${file}\`);
  const [header, ...lines] = readFileSync(file, "utf8").trimEnd().split("\\n");
  const columns = header.split(",");
  const rows = lines.map((line) => Object.fromEntries(line.split(",").map((v, i) => [columns[i], v])));
  return { columns, rows };
}

function measure(name, rows, columns) {
  const metric = metrics[name];
  if (metric === undefined) throw new Error(\`unknown metric "\${name}"; metrics: \${Object.keys(metrics).join(", ")}\`);
  for (const column of [metric.column, ...Object.keys(metric.where)].filter(Boolean)) {
    if (!columns.includes(column)) throw new Error(\`metric \${name}: column "\${column}" is not in \${config.source}\`);
  }
  const matching = rows.filter((row) => Object.entries(metric.where).every(([k, v]) => row[k] === v));
  if (metric.aggregate === "count") return matching.length;
  return matching.reduce((sum, row) => sum + Math.round(Number(row[metric.column]) * 100), 0) / 100;
}

const monthStart = (date, back) => {
  const d = new Date(\`\${date.slice(0, 7)}-01T00:00:00Z\`);
  d.setUTCMonth(d.getUTCMonth() - back);
  return d.toISOString().slice(0, 10);
};

const { columns, rows } = readRows(config.source);
const latest = rows.reduce((max, row) => (row.ordered_at > max ? row.ordered_at : max), "");
const end = monthStart(latest, -1);
const start = monthStart(latest, 11);
const previousStart = monthStart(latest, 23);
const between = (from, until) => rows.filter((r) => r.ordered_at >= from && r.ordered_at < until);
const current = between(start, end);
const previous = between(previousStart, start);

const formatters = {
  currency: new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }),
  number: new Intl.NumberFormat("en-US"),
};
const monthLabel = (iso) =>
  new Date(\`\${iso}T00:00:00Z\`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

const charts = [];
const html = page.blocks.map((block, i) => {
  if (block.type === "kpi") {
    const value = measure(block.metric, current, columns);
    const before = measure(block.metric, previous, columns);
    const change = before === 0 ? "" : \`\${value >= before ? "+" : ""}\${(((value - before) / before) * 100).toFixed(1)}%\`;
    const metric = metrics[block.metric];
    return \`<section class="kpi"><h2>\${metric.label}</h2><p class="value">\${formatters[metric.format].format(value)}</p><p class="change">\${change} vs previous 12 months</p></section>\`;
  }
  if (block.type === "line") {
    const labels = [];
    const values = [];
    for (let back = 11; back >= 0; back--) {
      const from = monthStart(latest, back);
      labels.push(monthLabel(from));
      values.push(measure(block.metric, between(from, monthStart(latest, back - 1)), columns));
    }
    charts.push({ id: \`chart-\${i}\`, type: "line", label: metrics[block.metric].label, labels, values });
    return \`<section class="chart"><h2>\${block.title}</h2><canvas id="chart-\${i}"></canvas></section>\`;
  }
  throw new Error(\`block \${i + 1}: unknown type "\${block.type}"\`);
});

mkdirSync(config.outDir, { recursive: true });
copyFileSync("node_modules/chart.js/dist/chart.umd.js", \`\${config.outDir}/chart.umd.js\`);
writeFileSync(
  \`\${config.outDir}/index.html\`,
  \`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>\${page.title}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header><h1>\${page.title}</h1><p>\${monthLabel(start)} – \${monthLabel(monthStart(latest, 0))}, compared with the previous 12 months</p></header>
<main>
\${html.join("\\n")}
</main>
<script src="chart.umd.js"></script>
<script>
const charts = \${JSON.stringify(charts)};
for (const c of charts) {
  new Chart(document.getElementById(c.id), { type: c.type, data: { labels: c.labels, datasets: [{ label: c.label, data: c.values }] }, options: { maintainAspectRatio: false } });
}
</script>
</body>
</html>
\`,
);
copyFileSync("style.css", \`\${config.outDir}/style.css\`);
console.log(\`wrote \${config.outDir}/index.html\`);
`;

export const PLAIN_STYLE = `body { font-family: system-ui, sans-serif; margin: 0; background: #f6f6f4; color: #1d1d1b; }
header, main { max-width: 1100px; margin: 0 auto; padding: 24px; }
header p { color: #66655f; margin: 4px 0 0; }
main { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; padding-top: 0; }
section { background: #fff; border: 1px solid #e3e2dc; border-radius: 8px; padding: 16px; }
section.chart { grid-column: 1 / -1; height: 320px; padding-bottom: 48px; }
h2 { font-size: 14px; margin: 0 0 8px; color: #44433e; }
.value { font-size: 32px; margin: 0; }
.change { color: #66655f; margin: 4px 0 0; }
@media (max-width: 640px) { main { grid-template-columns: 1fr; } }
`;

const FIX_CHECK_EDITS: [string, string][] = [
  ['source: "data/orders.csv"', 'source: "data/order.csv"'],
  ['column: "amount"', 'column: "amout"'],
  ['{ type: "kpi", metric: "orders" }', '{ type: "kpi", metric: "order" }'],
];

export function preparePlain(task: string, dir: string, csv: string): void {
  mkdirSync(dir, { recursive: true });
  if (task === "setup") {
    writeFileSync(join(dir, "orders.csv"), csv);
    return;
  }
  let build = PLAIN_BUILD;
  if (task === "fix-check") {
    for (const [from, to] of FIX_CHECK_EDITS) {
      if (!build.includes(from)) throw new Error(`plain build.mjs has no ${from}`);
      build = build.replace(from, to);
    }
  }
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data/orders.csv"), csv);
  writeFileSync(join(dir, "package.json"), PLAIN_PACKAGE);
  writeFileSync(join(dir, "build.mjs"), build);
  writeFileSync(join(dir, "style.css"), PLAIN_STYLE);
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline"], {
    cwd: dir,
    stdio: "ignore",
  });
  if (task !== "fix-check") execFileSync("npm", ["run", "build"], { cwd: dir, stdio: "ignore" });
}

export function htmlFiles(dir: string, depth = 3): string[] {
  if (depth < 0 || !existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return htmlFiles(path, depth - 1);
    return entry.name.endsWith(".html") ? [path] : [];
  });
}

export async function gradePages(
  task: string,
  root: string,
  pages: string[],
  csv: string,
  shots: string,
): Promise<PageGrade> {
  if (pages.length === 0)
    return { page: "", passed: false, failures: ["no HTML page"], mobileOverflow: false };
  mkdirSync(shots, { recursive: true });
  const orders = parseOrders(csv);
  let first: PageGrade | null = null;
  for (const page of pages) {
    const name = relative(root, page)
      .replaceAll("/", "_")
      .replace(/\.html$/, "");
    const grade = await gradePage(task, root, page, orders, join(shots, name));
    if (grade.passed) return grade;
    first ??= grade;
  }
  return first ?? { page: "", passed: false, failures: ["no HTML page"], mobileOverflow: false };
}

export async function gradePlain(
  task: string,
  dir: string,
  csv: string,
): Promise<TaskGrade & { page: PageGrade | null }> {
  if (task !== "setup") {
    const pkg = existsSync(join(dir, "package.json"))
      ? JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
      : {};
    if (typeof pkg.scripts?.build === "string") {
      const built = spawnSync("npm", ["run", "build"], { cwd: dir, encoding: "utf8" });
      if (built.status !== 0) {
        return { passed: false, failures: [`npm run build exits ${built.status}`], page: null };
      }
    }
  }
  const all = htmlFiles(dir);
  const preferred = all.filter((f) => relative(dir, f) === "dist/index.html");
  const page = await gradePages(
    task,
    dir,
    [...preferred, ...all.filter((f) => !preferred.includes(f))],
    csv,
    `${dir}.page`,
  );
  return { passed: page.passed, failures: page.failures, page };
}
