import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pauseOthers } from "../docker.ts";
import { serveStaticProcess } from "../static-server.ts";
import type { BenchContext, Target } from "../target.ts";
import { run, sha256File, timed } from "../util.ts";
import { hashTree, verifyStaticBuild } from "../verify.ts";

const dir = (ctx: BenchContext) => join(ctx.work, "hatchmark");
const STAGED_ONLY = ["data", "dist", ".hatchmark"];
const stagedSpec = (ctx: BenchContext) => hashTree([dir(ctx)], STAGED_ONLY);
const checkoutSpec = (ctx: BenchContext) =>
  hashTree([join(ctx.root, "bench/dashboards/hatchmark")]);
const cli = (ctx: BenchContext) => join(ctx.root, "packages/hatchmark/dist/cli/bin.js");

export const hatchmark: Target = {
  name: "hatchmark",
  version(ctx) {
    const pkg = JSON.parse(readFileSync(join(ctx.root, "packages/hatchmark/package.json"), "utf8"));
    const commit = run("git", ["rev-parse", "--short=10", "HEAD"], { cwd: ctx.root }).trim();
    return `${pkg.version} (${commit})`;
  },
  visuals: [
    {
      name: "kpi_revenue",
      kind: "number",
      selector: ".hm-strip > .hm-kpi:nth-child(1) .hm-kpi-value",
    },
    {
      name: "kpi_orders",
      kind: "number",
      selector: ".hm-strip > .hm-kpi:nth-child(2) .hm-kpi-value",
    },
    { name: "kpi_aov", kind: "number", selector: ".hm-strip > .hm-kpi:nth-child(3) .hm-kpi-value" },
    {
      name: "kpi_refund_rate",
      kind: "number",
      selector: ".hm-strip > .hm-kpi:nth-child(4) .hm-kpi-value",
    },
    {
      name: "line_revenue_by_region",
      kind: "line",
      selector: 'figure[data-hm-chart="revenue_by_region"] svg',
    },
    {
      name: "bar_revenue_by_channel",
      kind: "bars",
      selector: 'figure[data-hm-chart="revenue_by_channel"] svg',
    },
    {
      name: "table_by_country",
      kind: "table",
      selector: "table.hm-table",
      rows: "tbody tr",
    },
  ],
  async setup(ctx) {
    if (!existsSync(cli(ctx))) {
      throw new Error("packages/hatchmark/dist is missing; run pnpm build first");
    }
    rmSync(dir(ctx), { recursive: true, force: true });
    cpSync(join(ctx.root, "bench/dashboards/hatchmark"), dir(ctx), { recursive: true });
    mkdirSync(join(dir(ctx), "data"), { recursive: true });
    cpSync(ctx.dataFile, join(dir(ctx), "data/orders.csv"));
    run("node", [cli(ctx), "build", "--json"], { cwd: dir(ctx) });
  },
  async verify(ctx) {
    await verifyStaticBuild(
      ctx,
      join(dir(ctx), "data/orders.csv"),
      await stagedSpec(ctx),
      await checkoutSpec(ctx),
    );
  },
  async artifact(ctx) {
    return {
      dataset: await sha256File(join(dir(ctx), "data/orders.csv")),
      spec: await stagedSpec(ctx),
      build: await hashTree([join(ctx.root, "packages/hatchmark/dist")]),
      output: await hashTree([join(dir(ctx), "dist")]),
    };
  },
  async build(ctx) {
    rmSync(join(dir(ctx), "dist"), { recursive: true, force: true });
    rmSync(join(dir(ctx), ".hatchmark"), { recursive: true, force: true });
    return timed("node", [cli(ctx), "build", "--no-cache", "--json"], { cwd: dir(ctx) });
  },
  async start(ctx) {
    const resume = pauseOthers(null);
    const server = await serveStaticProcess(join(dir(ctx), "dist"));
    return {
      url: `${server.url}/bench/`,
      async close() {
        await server.close();
        resume();
      },
    };
  },
  async prepareInteraction() {},
  async commitInteraction(page) {
    await page.locator('button[data-hm-segment="emea"]').click();
  },
};
