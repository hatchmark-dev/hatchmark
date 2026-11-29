import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pauseOthers } from "../docker.ts";
import { HEAVY, HEAVY_VIEWPORT_HEIGHT } from "../heavy.ts";
import type { Visual } from "../probe.ts";
import { serveStaticProcess } from "../static-server.ts";
import type { BenchContext, Target } from "../target.ts";
import { run, sha256File, timed } from "../util.ts";
import { hashTree, verifyStaticBuild } from "../verify.ts";

export const EVIDENCE_TEMPLATE = "https://github.com/evidence-dev/template";
export const EVIDENCE_TEMPLATE_COMMIT = "ec9e0f5";

const KPI = "#evidence-main-article > div.inline-block .text-xl";
const CHART = "#evidence-main-article .chart-container canvas";
const dir = (ctx: BenchContext) => join(ctx.work, "evidence");
const SPEC = ["evidence.config.yaml", "pages", "sources/orders/connection.yaml"];
const specOf = (base: string) => hashTree(SPEC.map((path) => join(base, path)));
const env = { SEND_ANONYMOUS_USAGE_STATS: "no", NODE_ENV: "production" };

export const evidence: Target = {
  name: "evidence",
  version(ctx) {
    const pkg = JSON.parse(
      readFileSync(join(dir(ctx), "node_modules/@evidence-dev/evidence/package.json"), "utf8"),
    );
    return `@evidence-dev/evidence ${pkg.version}`;
  },
  visuals: [
    { name: "kpi_revenue", kind: "number", selector: KPI, index: 0 },
    { name: "kpi_orders", kind: "number", selector: KPI, index: 1 },
    { name: "kpi_aov", kind: "number", selector: KPI, index: 2 },
    { name: "kpi_refund_rate", kind: "number", selector: KPI, index: 3 },
    { name: "line_revenue_by_region", kind: "line", canvas: true, selector: CHART, index: 0 },
    { name: "bar_revenue_by_channel", kind: "bars", canvas: true, selector: CHART, index: 1 },
    {
      name: "table_by_country",
      kind: "table",
      selector: '[data-testid="DataTable-by_country"] table',
      rows: "tr:has(td)",
    },
  ],
  async setup(ctx) {
    const target = dir(ctx);
    if (!existsSync(join(target, "node_modules/@evidence-dev/evidence"))) {
      rmSync(target, { recursive: true, force: true });
      run("git", ["clone", "--quiet", EVIDENCE_TEMPLATE, target]);
      run("git", ["checkout", "--quiet", EVIDENCE_TEMPLATE_COMMIT], { cwd: target });
      rmSync(join(target, ".git"), { recursive: true, force: true });
      rmSync(join(target, "sources"), { recursive: true, force: true });
      rmSync(join(target, "pages"), { recursive: true, force: true });
      ctx.log("evidence: npm ci (pinned template lockfile)");
      run("nice", ["-n", "10", "npm", "ci", "--no-audit", "--no-fund"], { cwd: target, env });
    }
    const inputs = `${await specOf(join(ctx.root, "bench/dashboards/evidence"))} ${ctx.dataset.sha256}\n`;
    const built = join(target, "build-inputs.txt");
    if (existsSync(built) && readFileSync(built, "utf8") === inputs) return;
    rmSync(built, { force: true });
    cpSync(join(ctx.root, "bench/dashboards/evidence"), target, { recursive: true });
    cpSync(ctx.dataFile, join(target, "sources/orders/orders.csv"));
    await this.build?.(ctx);
    writeFileSync(built, inputs);
  },
  async verify(ctx) {
    await verifyStaticBuild(
      ctx,
      join(dir(ctx), "sources/orders/orders.csv"),
      await specOf(dir(ctx)),
      await specOf(join(ctx.root, "bench/dashboards/evidence")),
    );
  },
  async artifact(ctx) {
    return {
      dataset: await sha256File(join(dir(ctx), "sources/orders/orders.csv")),
      spec: await specOf(dir(ctx)),
      build: await hashTree([join(dir(ctx), "package-lock.json")]),
      output: await hashTree([join(dir(ctx), "build")]),
    };
  },
  async build(ctx) {
    const target = dir(ctx);
    for (const path of ["build", ".evidence/template/static/data", ".evidence/meta"]) {
      rmSync(join(target, path), { recursive: true, force: true });
    }
    const sources = await timed("npm", ["run", "sources"], { cwd: target, env });
    const build = await timed("npm", ["run", "build"], { cwd: target, env });
    return sources + build;
  },
  async start(ctx) {
    const resume = pauseOthers(null);
    const server = await serveStaticProcess(join(dir(ctx), "build"));
    return {
      url: `${server.url}/`,
      async close() {
        await server.close();
        resume();
      },
    };
  },
  async prepareInteraction(page) {
    const option = page.getByRole("option", { name: "EMEA", exact: true });
    if (!(await option.isVisible())) await page.getByRole("combobox", { name: "Region" }).click();
    await option.waitFor();
  },
  async commitInteraction(page) {
    await page.getByRole("option", { name: "EMEA", exact: true }).click();
  },
};

const heavyVisuals = (): Visual[] => {
  let kpi = 0;
  let chart = 0;
  return HEAVY.map((visual): Visual => {
    if (visual.kind === "number")
      return { name: visual.name, kind: "number", selector: KPI, index: kpi++ };
    if (visual.kind === "table")
      return {
        name: visual.name,
        kind: "table",
        selector: `[data-testid="DataTable-${visual.name}"] table`,
        rows: "tr:has(td)",
      };
    return {
      name: visual.name,
      kind: visual.kind === "bars" ? "bars" : "line",
      canvas: true,
      area: visual.kind === "area",
      ...(visual.kind === "bars" ? {} : { legendHeight: 40 }),
      selector: CHART,
      index: chart++,
    };
  });
};

export const evidenceHeavy: Target = {
  ...evidence,
  name: "evidence-heavy",
  visuals: heavyVisuals(),
  viewportHeight: HEAVY_VIEWPORT_HEIGHT,
  expectations(oracle) {
    if (!oracle.heavy) throw new Error("the heavy page needs the heavy oracle");
    return { load: oracle.heavy.all, filtered: oracle.heavy.emea };
  },
  async start(ctx) {
    const session = await evidence.start(ctx);
    return { ...session, url: `${session.url}heavy` };
  },
};
