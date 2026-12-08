import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build } from "../../src/cli/commands/build.js";
import type { CommandContext } from "../../src/cli/io.js";
import { blockReach, joinPage, splitPage } from "../../src/compiler/index.js";
import type { PageData } from "../../src/compiler/page-state.js";
import { blockMetricSets, type Project } from "../../src/spec/index.js";
import { EXAMPLE, loadAt, removeProjects, writeProject } from "../node/fixture.js";

const REPO_EXAMPLES = path.resolve(EXAMPLE, "../../../../examples");
const QUICK = ["global-sales", "juniper-co", "meridian-pay"];

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  await removeProjects();
});

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

async function builtPages(
  name: string,
): Promise<{ project: Project; pages: Map<string, PageData> }> {
  const from = name === "global-sales" ? EXAMPLE : path.join(REPO_EXAMPLES, name);
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-split-"));
  dirs.push(root);
  await cp(from, root, { recursive: true });
  const ctx: CommandContext = { io, root, mode: "json", color: false, quiet: false };
  const result = await build(ctx, { out: "split-out", freshness: true, cache: false });
  expect(result.exitCode).toBe(0);
  const { project } = await loadAt(root);
  const api = path.join(root, "split-out/_hatchmark/api/dashboards");
  const pages = new Map<string, PageData>();
  for (const file of await readdir(api, { recursive: true })) {
    if (!file.endsWith(".json")) continue;
    const { positional: _, ...page } = JSON.parse(await readFile(path.join(api, file), "utf8"));
    pages.set(file.slice(0, -".json".length), page as PageData);
  }
  return { project, pages };
}

function collect(value: unknown, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) for (const item of value) collect(item, visit);
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value)) {
      if (key === "dashboard" && typeof item === "object") continue;
      visit(key, item);
      collect(item, visit);
    }
}

function carried(page: PageData) {
  const blocks = new Set<string>();
  const metrics = new Set<string>();
  const measures = new Set<string>();
  collect(page, (key, value) => {
    if (key === "blocks" && Array.isArray(value))
      for (const b of value)
        if (typeof b === "object" && b !== null && "id" in b && "type" in b)
          blocks.add(String(b.id));
    if (key === "metrics" && typeof value === "object" && value !== null && !Array.isArray(value))
      for (const name of Object.keys(value)) metrics.add(name);
    if (key === "measures" && Array.isArray(value))
      for (const m of value)
        if (typeof m === "object" && m !== null && "metric" in m && "components" in m)
          measures.add(String(m.metric));
  });
  return { blocks, metrics, measures };
}

function textOrders(page: PageData): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const walk = (value: unknown, at: string): void => {
    if (typeof value !== "object" || value === null) return;
    for (const [key, item] of Object.entries(value)) {
      if (key === "blocks") continue;
      if (key === "textOrder" && Array.isArray(item)) found.set(at, item as string[]);
      else walk(item, `${at}/${key}`);
    }
  };
  walk(page, "");
  return found;
}

function sortedTexts(page: PageData): unknown {
  return JSON.parse(JSON.stringify(page), (key, value) =>
    key === "textOrder" && Array.isArray(value) ? [...value].sort() : value,
  );
}

function isSubsequence(list: readonly string[], of: readonly string[]): boolean {
  let at = 0;
  for (const item of list) {
    at = of.indexOf(item, at);
    if (at < 0) return false;
    at++;
  }
  return true;
}

const examples = process.env.HM_SWEEP === "full" ? null : QUICK;

describe("splitPage and joinPage", { timeout: 120_000 }, async () => {
  const names = examples ?? [
    "global-sales",
    ...(await readdir(REPO_EXAMPLES, { recursive: true }))
      .filter(
        (file) => file.endsWith(`${path.sep}hatchmark.yaml`) && !file.includes("node_modules"),
      )
      .map((file) => path.dirname(file))
      .filter((dir) => !dir.includes(path.sep)),
  ];
  for (const example of names) {
    it(`cuts every page of ${example} so each part carries only its block and metric set, and joins it back`, async () => {
      const { project, pages } = await builtPages(example);
      expect(pages.size).toBeGreaterThan(0);
      for (const [name, page] of pages) {
        const reach = blockReach(project, name);
        const { shell, parts } = splitPage(page, reach);
        const joined = joinPage(
          shell,
          parts.map((p) => p.page),
        );
        expect(sortedTexts(joined)).toEqual(sortedTexts(page));
        for (const part of parts)
          for (const [at, list] of textOrders(part.page))
            expect(isSubsequence(list, textOrders(page).get(at) ?? []), at).toBe(true);

        const own = carried(shell.page);
        expect([...own.blocks]).toEqual([]);
        expect([...own.metrics]).toEqual([]);
        expect([...own.measures]).toEqual([]);
        expect(shell.page.segments?.crossfilter?.flatMap((c) => c.options) ?? []).toEqual([]);
        expect(Object.keys(shell.page.segments?.picks ?? {})).toEqual([]);
        const read = new Set([...reach.sources.values()].flat());
        expect(shell.page.data.horizons.filter((h) => read.has(h.source))).toEqual([]);

        for (const { block: id, metrics, page: part } of parts) {
          const set = new Set(metrics);
          const found = carried(part);
          expect([...found.blocks].filter((b) => b !== id)).toEqual([]);
          expect([...found.metrics].filter((m) => !set.has(m))).toEqual([]);
          expect([...found.measures].filter((m) => project.metrics.has(m) && !set.has(m))).toEqual(
            [],
          );
        }
      }
    });
  }
});

function orders(costScale: number): string {
  const lines = ["ordered_at,region,channel,amount,cost"];
  const regions = ["US", "Europe", "Asia Pacific"];
  const channels = ["Direct", "Partner"];
  for (let day = 0; day < 300; day++) {
    const date = new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10);
    for (const [r, region] of regions.entries())
      for (const [c, channel] of channels.entries()) {
        const amount = 100 + ((day * 7 + r * 13 + c * 5) % 50);
        lines.push(`${date},${region},${channel},${amount},${(amount * costScale * (r + 2)) / 10}`);
      }
  }
  return `${lines.join("\n")}\n`;
}

async function costProject(costScale: number) {
  const metric = (body: Record<string, unknown>) => ({
    format: { type: "currency" },
    better: "up",
    ...body,
  });
  const sum = (label: string, column: string) =>
    metric({
      label,
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column,
      time: "ordered_at",
    });
  const { root } = await writeProject({
    "hatchmark.yaml": {
      version: 1,
      name: "Northwind Outfitters",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      anchors: { week: "monday" },
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      telemetry: false,
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": orders(costScale),
    "metrics/revenue.yaml": sum("Revenue", "amount"),
    "metrics/cost.yaml": sum("Cost", "cost"),
    "metrics/profit.yaml": metric({ label: "Profit", type: "formula", expr: "revenue - cost" }),
    "metrics/cost_share.yaml": metric({
      label: "Cost share",
      type: "ratio",
      numerator: "cost",
      denominator: "revenue",
      format: { type: "percent" },
    }),
    "dashboards/margins.yaml": {
      title: "Margins",
      period: { asOf: "latest_data", range: "last_90_days", compare: "previous_period" },
      filters: [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_90_days"],
          default: "last_90_days",
        },
        { type: "select", id: "region", label: "Region", column: "region", multiple: true },
      ],
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue" },
        { type: "kpi", id: "profit", metric: "profit" },
        { type: "kpi", id: "cost_share", metric: "cost_share" },
        { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" },
        {
          type: "line",
          id: "trend",
          metrics: ["revenue"],
          grain: "week",
          title: "Revenue against {{cost}} of cost",
        },
        { type: "text", id: "note", markdown: "Revenue was {{revenue}}." },
        { type: "text", id: "cost_note", markdown: "Cost was {{cost}}." },
      ],
    },
  });
  return root;
}

describe("split output against a changed metric", { timeout: 120_000 }, () => {
  it("keeps the shell and every block outside the metric's reach identical when only its numbers change", async () => {
    const split = async (scale: number) => {
      const root = await costProject(scale);
      const ctx: CommandContext = { io, root, mode: "json", color: false, quiet: false };
      const built = await build(ctx, { freshness: true, cache: false });
      expect(built.json).toMatchObject({ ok: true });
      const { project } = await loadAt(root);
      const { positional: _, ...page } = JSON.parse(
        await readFile(path.join(root, "dist/_hatchmark/api/dashboards/margins.json"), "utf8"),
      );
      const sets = blockMetricSets(project, "margins");
      const split = splitPage(page as PageData, blockReach(project, "margins"));
      const byKey = new Map(
        split.parts.map((p) => [p.pick === undefined ? p.block : `${p.block}@${p.pick}`, p]),
      );
      return { sets, shell: split.shell, parts: byKey };
    };
    const before = await split(1);
    const after = await split(3);
    expect(Object.fromEntries(before.sets)).toEqual({
      revenue: ["revenue"],
      profit: ["cost", "profit", "revenue"],
      cost_share: ["cost", "cost_share", "revenue"],
      by_channel: ["revenue"],
      trend: ["cost", "revenue"],
      note: ["revenue"],
      cost_note: ["cost"],
    });
    expect(after.shell).toEqual(before.shell);
    expect(before.parts.get("revenue")?.page.periods?.custom).toBeDefined();
    expect(before.parts.get("by_channel")?.page.segments?.combine).toBeDefined();
    expect(before.parts.get("revenue@channel")?.metrics).toEqual(["revenue"]);
    expect(before.parts.get("cost_share@channel")?.metrics).toEqual([
      "cost",
      "cost_share",
      "revenue",
    ]);
    expect(before.parts.get("profit@channel")?.metrics).toEqual(["cost", "profit", "revenue"]);
    expect([...after.parts.keys()]).toEqual([...before.parts.keys()]);
    for (const [key, part] of before.parts) {
      const changed = after.parts.get(key);
      if (part.metrics.includes("cost")) expect(changed, key).not.toEqual(part);
      else expect(changed, key).toEqual(part);
    }
  });
  it("writes split pages whose HTML holds none of the metric's numbers, and a manifest of block files", async () => {
    const built = async (scale: number) => {
      const root = await costProject(scale);
      const ctx: CommandContext = { io, root, mode: "json", color: false, quiet: false };
      expect((await build(ctx, { split: true, cache: false })).json).toMatchObject({ ok: true });
      const dist = path.join(root, "dist");
      const read = (file: string) => readFile(path.join(dist, file), "utf8");
      const files = (await readdir(dist, { recursive: true })).sort();
      const manifest = () => readFile(path.join(root, ".hatchmark", "split.json"), "utf8");
      return { read, files, manifest };
    };
    const before = await built(1);
    const after = await built(3);
    expect(after.files).toEqual(before.files);
    expect(before.files.filter((f) => f.startsWith("_hatchmark/api"))).toEqual([]);
    expect(before.files.filter((f) => f.endsWith("split.json"))).toEqual([]);
    const manifest = JSON.parse(await before.manifest());
    expect(manifest).toEqual({
      format_version: "1",
      pages: [
        {
          page: "margins",
          file: "margins/index.html",
          parts: expect.arrayContaining(
            ["revenue", "cost_share", "by_channel", "trend", "note", "cost_note"].map((block) => ({
              block,
              file: `margins/_blocks/${block}.json`,
              metrics: expect.any(Array),
            })),
          ),
        },
      ],
      metrics: [
        { name: "cost", uses: [] },
        { name: "cost_share", uses: ["cost", "revenue"] },
        { name: "profit", uses: ["cost", "revenue"] },
        { name: "revenue", uses: [] },
      ],
    });
    const html = await before.read("margins/index.html");
    expect(html).toContain('<script type="application/json" data-hm-split>');
    expect(await after.read("margins/index.html")).toBe(html);
    for (const { file, metrics } of manifest.pages[0].parts) {
      const same = (await after.read(file)) === (await before.read(file));
      expect(same, file).toBe(!metrics.includes("cost"));
    }
  });

  it("writes the manifest to HATCHMARK_STATE_DIR when it is set, and never into the output directory", async () => {
    const root = await costProject(1);
    const state = path.join(root, "state");
    const ctx: CommandContext = {
      io: { ...io, env: { HATCHMARK_STATE_DIR: state } },
      root,
      mode: "json",
      color: false,
      quiet: false,
    };
    expect((await build(ctx, { split: true, cache: false })).json).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(path.join(state, "split.json"), "utf8"))).toMatchObject({
      format_version: "1",
    });
    const files = await readdir(path.join(root, "dist"), { recursive: true });
    expect(files.filter((f) => f.endsWith("split.json"))).toEqual([]);
  });
});
