import { describe, expect, it } from "vitest";
import { crossfilterColumns } from "../../src/compiler/crossfilter.js";
import { heatmapScale } from "../../src/compiler/heatmap.js";
import type { HeatmapData } from "../../src/compiler/index.js";
import { classOf } from "../../src/compiler/map-scale.js";
import { renderDashboardPage } from "../../src/render/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, run, writeProject } from "./fixture.js";

const ASSETS = { runtime: "../_hatchmark/hatchmark.js", fonts: {} };
const PERIOD = { asOf: "2026-05-20", range: "all_time", compare: "none" };

describe("heatmap review regressions", () => {
  it("returns a scale for neighbouring doubles instead of stepping forever", () => {
    expect(heatmapScale([5, 5]).classes).toBe(1);
    const scale = heatmapScale([5, 5.000000000000001]);
    expect(scale.domain).toEqual([5, 5.000000000000001]);
    expect(
      scale.breaks.every(
        (b, i, all) => b > 5 && b < 5.000000000000001 && (i === 0 || b > (all[i - 1] as number)),
      ),
    ).toBe(true);
    expect(heatmapScale([1e300, 1.0000000000000002e300]).classes).toBeGreaterThanOrEqual(1);
    for (const pair of [
      [9007199254740992, 9007199254740994],
      [-9007199254740994, -9007199254740992],
      [1, 2],
      [0, 3],
      [5, 5.000000000000001],
    ]) {
      const [lo, hi] = pair as [number, number];
      const { breaks, classes } = heatmapScale(pair);
      expect(classes).toBe(breaks.length + 1);
      breaks.forEach((b, i) => {
        expect(b).toBeGreaterThan(i === 0 ? lo : (breaks[i - 1] as number));
        expect(b).toBeLessThanOrEqual(hi);
      });
    }
    expect(heatmapScale([9007199254740992, 9007199254740994]).breaks).toEqual([]);
    expect(heatmapScale([-9007199254740994, -9007199254740991]).breaks).toEqual([]);
    expect(heatmapScale([-9007199254740996, -9007199254740990]).breaks).toEqual([]);
    expect(heatmapScale([0, 3]).breaks).toEqual([2]);
    const diverging = heatmapScale([-5, 7]);
    expect(diverging.breaks).toEqual([0]);
    expect(diverging.midpoint).toBe(0);
  });

  it("cuts any finite values only at strictly increasing points with values on both sides", () => {
    let seed = 563;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const edges = [
      3,
      -(2 ** 53) - 2,
      -(2 ** 53) - 6,
      2 ** 53 - 1,
      1 - 2 ** 53,
      0,
      1,
      -1,
      2 ** 53,
      -(2 ** 53),
      2 ** 53 + 2,
      Number.MAX_VALUE,
      -Number.MAX_VALUE,
      5e-324,
    ];
    for (let i = 0; i < 2000; i++) {
      const size = 2 + Math.floor(next() * 6);
      const values = Array.from({ length: size }, () => {
        const r = next();
        if (r < 0.2) return edges[Math.floor(next() * edges.length)] as number;
        if (r < 0.5) return Math.round((next() - 0.5) * 10 ** Math.floor(next() * 18));
        const base = (next() - 0.5) * 10 ** Math.floor(next() * 40 - 20);
        return r < 0.7 ? base : base + Number.EPSILON * Math.abs(base) * Math.floor(next() * 3);
      });
      const { breaks, classes } = heatmapScale(values);
      const lo = Math.min(...values);
      const hi = Math.max(...values);
      expect(classes, String(values)).toBe(breaks.length + 1);
      const filled = new Set(values.map((v) => classOf(v, breaks)));
      expect(filled.size, `every class holds a value: ${values} ${breaks}`).toBe(classes);
      breaks.forEach((b, k) => {
        expect(Number.isFinite(b), String(values)).toBe(true);
        expect(b, String(values)).toBeGreaterThan(k === 0 ? lo : (breaks[k - 1] as number));
        expect(b, String(values)).toBeLessThanOrEqual(hi);
      });
    }
  });

  it("builds a ratio heatmap whose two cells are neighbouring doubles", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Doubles",
        sources: { r: { type: "csv", path: "data/r.csv" } },
      },
      "data/r.csv":
        "region,product,n,d\nWest,Alpha,5000000000000000,1000000000000000\nWest,Beta,5000000000000001,1000000000000000\n",
      "metrics/num.yaml": metric({ type: "aggregate", table: "r", aggregate: "sum", column: "n" }),
      "metrics/den.yaml": metric({ type: "aggregate", table: "r", aggregate: "sum", column: "d" }),
      "metrics/share.yaml": metric({ type: "ratio", numerator: "num", denominator: "den" }),
      "dashboards/grid.yaml": {
        title: "Grid",
        period: PERIOD,
        blocks: [{ type: "heatmap", id: "grid", y: "region", x: "product", value: "share" }],
      },
    });
    const b = (await run(root, project, "grid")).data?.blocks.find(
      (x) => x.id === "grid",
    ) as HeatmapData;
    expect(b.cells[0]?.map((c) => c?.value)).toHaveLength(2);
    await removeProjects();
  });

  it("types a category heatmap's row pick from its category source, so a same-named number column elsewhere is left alone", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Lanes",
        sources: { s: { type: "csv", path: "data/s.csv" }, n: { type: "csv", path: "data/n.csv" } },
      },
      "data/s.csv": "lane,product,status\nNorth,Paid,Live\nSouth,Free,Draft\n",
      "data/n.csv": "lane,quantity\n1,3\n2,4\n",
      "metrics/count.yaml": metric({ type: "aggregate", table: "n", aggregate: "count" }),
      "dashboards/lanes.yaml": {
        title: "Lanes",
        period: PERIOD,
        blocks: [
          { type: "heatmap", id: "grid", x: "product", y: "lane", value: "status" },
          { type: "kpi", id: "count", metric: "count" },
        ],
      },
    });
    const crossed = { ...project, crossfilter: true as const };
    expect(crossfilterColumns(crossed, "lanes")).toEqual([
      { id: "lane", column: "lane", blocks: ["grid"], kind: "text" },
    ]);
    expect((await buildProject(root)).code).toBe(0);
    await removeProjects();
  });

  it("says No value for a pair whose rows have no category, and No data only for a missing pair", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Blanks",
        sources: { s: { type: "csv", path: "data/s.csv" } },
      },
      "data/s.csv": "region,product,status\nNorth,Alpha,\nSouth,Beta,Live\n",
      "dashboards/blanks.yaml": {
        title: "Blanks",
        period: PERIOD,
        blocks: [{ type: "heatmap", id: "grid", y: "region", x: "product", value: "status" }],
      },
    });
    const data = (await run(root, project, "blanks")).data;
    if (data === undefined) throw new Error("no data");
    const html = renderDashboardPage(data, { assets: ASSETS });
    expect(html).toContain('data-hm-h="North · Alpha" data-hm-v="No value" data-hm-n="1 row"');
    expect(html).toContain('data-hm-h="North · Beta" data-hm-v="No data"');
    expect(html).toContain("No data or value</span>");
    await removeProjects();
  });
});

describe("heatmap edges", () => {
  const CSV = [
    "sold_at,store,region,cat,amount",
    "2026-01-05T10:00:00Z,A,North,red,1200",
    "2026-01-06T10:00:00Z,A,South,,1500",
    "2026-01-07T10:00:00Z,B,North,,2100",
    "2026-01-08T10:00:00Z,B,North,,1999",
    "2026-01-09T10:00:00Z,B,South,blue,1000",
    "2026-01-11T10:00:00Z,C,South,blue,1300",
    "2026-01-12T10:00:00Z,C,West,green,2500",
    "2026-01-13T10:00:00Z,D,East,red,1100",
    "2026-01-14T10:00:00Z,D,East,red,1150",
    "2026-01-15T10:00:00Z,D,East,blue,1180",
  ].join("\n");
  const sale = (body: Record<string, unknown>, format: unknown = { type: "currency" }) =>
    metric({ label: "M", type: "aggregate", table: "sales", time: "sold_at", ...body }, format);
  const page = (extra: Record<string, unknown>) => ({
    title: "Edge",
    period: { asOf: "2026-02-01", range: "all_time", compare: "none" },
    blocks: [{ type: "heatmap", id: "h", y: "store", x: "region", ...extra }],
  });
  const files = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Edge",
      sources: { sales: { type: "csv", path: "data/sales.csv" } },
    },
    "data/sales.csv": `${CSV}\n`,
    "metrics/top_sale.yaml": sale({ label: "Largest sale", aggregate: "max", column: "amount" }),
    "metrics/low_sale.yaml": sale({ label: "Smallest sale", aggregate: "min", column: "amount" }),
    "metrics/orders.yaml": sale({ label: "Orders", aggregate: "count" }, { type: "number" }),
    "dashboards/top.yaml": page({ value: "top_sale" }),
    "dashboards/low.yaml": page({ value: "low_sale" }),
    "dashboards/blank.yaml": page({ value: "cat" }),
    "dashboards/limit.yaml": page({ value: "orders", limit: 2 }),
  };
  const open = async (name: string) => {
    const { root, project } = await writeProject(files);
    const result = await run(root, project, name);
    const data = result.data;
    if (data === undefined) throw new Error("no data");
    const block = data.blocks.find((x) => x.id === "h") as HeatmapData;
    return { result, block, html: renderDashboardPage(data, { assets: ASSETS }) };
  };

  it("keeps a currency min or max in its format, with the usual shading, even when every cell looks like a year", async () => {
    for (const name of ["top", "low"]) {
      const { block, html } = await open(name);
      expect(block.years).toBeUndefined();
      expect(block.reversed).toBeUndefined();
      expect(html).toContain("$1,200");
      expect(html).not.toContain("Earlier years");
    }
    await removeProjects();
  });

  it("labels a category whose text is (empty) in quotes, as maps and scatter plots do", async () => {
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Quoted",
        sources: { s: { type: "csv", path: "data/s.csv" } },
      },
      "data/s.csv":
        "region,product,status\nNorth,Alpha,(empty)\nSouth,Beta,Live\nSouth,Alpha,Live\n",
      "dashboards/quoted.yaml": {
        title: "Quoted",
        period: PERIOD,
        blocks: [{ type: "heatmap", id: "grid", y: "region", x: "product", value: "status" }],
      },
    });
    const b = (await run(root, project, "quoted")).data?.blocks.find(
      (x) => x.id === "grid",
    ) as HeatmapData;
    expect(b.categories?.map((c) => [c.key, c.label, c.slot])).toEqual([
      ["Live", "Live", 1],
      ["(empty)", '"(empty)"', 2],
    ]);
    await removeProjects();
  });

  it("tells a pair with only blank categories (No value) from a missing pair (No data), and names the split cell", async () => {
    const { result, html } = await open("blank");
    expect(html).toContain('data-hm-h="B · North" data-hm-v="No value" data-hm-n="2 rows"');
    expect(html).toContain('data-hm-h="A · South" data-hm-v="No value" data-hm-n="1 row"');
    expect(html).toContain('data-hm-h="A · West" data-hm-v="No data"');
    const split = result.diagnostics.find((d) => d.code === "HM4097");
    expect(split?.message).toContain("such as D · East;");
    await removeProjects();
  });

  it("draws only the columns, classes and order the kept rows fill, in whole-number classes for counts", async () => {
    const { block } = await open("limit");
    expect(block.more).toBe(2);
    for (let k = 0; k < block.columns.length; k++) {
      expect(block.cells.some((row) => row[k] !== null)).toBe(true);
    }
    const values = block.cells
      .flat()
      .flatMap((c) => (typeof c?.value === "number" ? [c.value] : []));
    expect(block.scale?.domain).toEqual([Math.min(...values), Math.max(...values)]);
    expect(block.scale?.breaks.every(Number.isInteger)).toBe(true);
    await removeProjects();
  });
});
