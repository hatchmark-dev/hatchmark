import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type SegmentData, stateKey } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, checkProject, metric, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

afterAll(removeProjects);

const CHANNELS = ["Email", "Social", "Paid"];
const ORDERS = Array.from({ length: 60 }, (_, i) => ({
  day: `2026-05-${String((i % 28) + 1).padStart(2, "0")}`,
  channel: CHANNELS[i % 3] as string,
  amount: i + 1,
}));
const VISITS = Array.from({ length: 28 }, (_, i) => ({
  day: `2026-05-${String(i + 1).padStart(2, "0")}`,
  visits: 100 + i,
}));

type Diagnostic = { code: string; message: string; severity: string; pointer?: string };

const WINDOW_START = "2026-05-02";

const sumWhere = (channel: string) =>
  ORDERS.filter((o) => o.channel === channel && o.day >= WINDOW_START).reduce(
    (sum, o) => sum + o.amount,
    0,
  );

async function project(filters: unknown[], report?: string) {
  const base = { type: "aggregate", time: "ordered_at" };
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "select",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        visits: { type: "csv", path: "data/visits.csv" },
      },
    },
    "data/orders.csv": `ordered_at,channel,amount\n${ORDERS.map((o) => `${o.day}T12:00:00Z,${o.channel},${o.amount}`).join("\n")}\n`,
    "data/visits.csv": `day,visits\n${VISITS.map((v) => `${v.day},${v.visits}`).join("\n")}\n`,
    "metrics/revenue.yaml": metric({
      ...base,
      table: "orders",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/visits.yaml": metric({
      type: "aggregate",
      table: "visits",
      time: "day",
      aggregate: "sum",
      column: "visits",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-05-31", range: "last_30_days", compare: "none" },
      filters,
      blocks: [{ type: "kpi", id: "k", metric: "revenue" }],
    },
    ...(report === undefined ? {} : { "reports/r.md": report }),
  });
}

const embedded = (html: string) =>
  readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "null",
    ),
  ) as SegmentData | null;

const kpi = (state: SegmentData["states"][string] | undefined) =>
  (state?.data.blocks[0] as { value?: number } | undefined)?.value;

describe("select filter with options", () => {
  it("offers exactly the listed values in their order, with no All, opening on the first", async () => {
    const { root } = await project([
      { type: "select", id: "channel", column: "channel", options: ["Social", "Email"] },
    ]);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
    const data = embedded(html);
    expect(data?.selects?.[0]).toMatchObject({ listed: true });
    expect(data?.selects?.[0]?.options.map((o) => o.key)).toEqual(["Social", "Email"]);
    expect(Object.keys(data?.states ?? {}).sort()).toEqual(
      [stateKey([["Email"]], ""), stateKey([["Social"]], "")].sort(),
    );
    for (const channel of ["Social", "Email"])
      expect(kpi(data?.states[stateKey([[channel]], "")])).toBe(sumWhere(channel));
    expect(html).not.toMatch(/ data-hm-all[ >]/);
    expect(html).toContain(
      'aria-checked="true" tabindex="0" data-hm-option="Social">Social</button>',
    );
  });

  it("opens on its default, and builds every non-empty set with multiple", async () => {
    const { root } = await project([
      {
        type: "select",
        id: "channel",
        column: "channel",
        options: CHANNELS,
        multiple: true,
        default: ["Paid"],
      },
    ]);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
    const data = embedded(html);
    expect(Object.keys(data?.states ?? {})).toHaveLength(7);
    expect(data?.states[stateKey([[]], "")]).toBeUndefined();
    const all = data?.states[stateKey([["Email", "Social", "Paid"]], "")];
    expect(kpi(all)).toBe(CHANNELS.reduce((sum, c) => sum + sumWhere(c), 0));
    expect(html).toContain('aria-selected="true" data-hm-option="Paid"');
    expect(html).not.toMatch(/ data-hm-all[ >]/);
  });

  it("warns about an option no row holds, at that option", async () => {
    const { root } = await project([
      { type: "select", id: "channel", column: "channel", options: ["Email", "Print"] },
    ]);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const hit = (built.report as { diagnostics: Diagnostic[] }).diagnostics.find(
      (d) => d.code === "HM4028",
    );
    expect(hit).toMatchObject({ severity: "warning", pointer: "/filters/0/options/1" });
    expect(hit?.message).toContain('option "Print" of filter "channel" matches no row');
  });

  it("refuses a default outside options and an option listed twice", async () => {
    const { root } = await project([
      {
        type: "select",
        id: "channel",
        column: "channel",
        options: ["Email", "Paid", "Email"],
        default: "Social",
      },
    ]);
    const built = await buildProject(root);
    expect(built.code).not.toBe(0);
    const found = (built.report as { diagnostics: Diagnostic[] }).diagnostics
      .filter((d) => d.code === "HM3007")
      .map((d) => [d.pointer, d.message]);
    expect(found).toEqual([
      ["/filters/0/options/2", 'option "Email" is listed twice'],
      ["/filters/0/default", 'default "Social" is not one of options (Email, Paid, Email)'],
    ]);
  });

  it("refuses an empty default and a blank option, which would show no listed value", async () => {
    const { root } = await project([
      {
        type: "select",
        id: "channel",
        column: "channel",
        options: ["", "Email"],
        multiple: true,
        default: [],
      },
    ]);
    const built = await buildProject(root);
    expect(built.code).not.toBe(0);
    expect(
      (built.report as { diagnostics: Diagnostic[] }).diagnostics
        .filter((d) => d.code === "HM3007")
        .map((d) => d.pointer),
    ).toEqual(["/filters/0/options/0", "/filters/0/default"]);
  });
});

describe("two spellings of one map region as two options", () => {
  const regionProject = (filter: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "states",
        timezone: "UTC",
        sources: { orders: { type: "csv", path: "data/orders.csv" } },
      },
      "data/orders.csv":
        "ordered_at,state,amount\n2026-05-02T12:00:00Z,CA,1\n2026-05-03T12:00:00Z,California,2\n2026-05-04T12:00:00Z,TX,4\n",
      "metrics/revenue.yaml": metric({
        type: "aggregate",
        time: "ordered_at",
        table: "orders",
        aggregate: "sum",
        column: "amount",
      }),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "2026-05-31", range: "last_30_days", compare: "none" },
        filters: [{ type: "select", id: "state", column: "state", ...filter }],
        blocks: [
          { type: "kpi", id: "k", metric: "revenue" },
          { type: "map", id: "m", geo: "us-states", region: "state", value: "revenue" },
        ],
      },
      ...extra,
    });
  const repeated = (report: unknown) =>
    (report as { diagnostics: Diagnostic[] }).diagnostics
      .filter((d) => d.code === "HM3007")
      .map((d) => [d.pointer, d.message]);
  const CALIFORNIA = [
    "/filters/0/options/1",
    'option "California" of filter "state" names the same region as "CA", so it would offer one choice twice',
  ];

  it("refuses them at build and at check", async () => {
    const { root } = await regionProject({ options: ["CA", "California", "TX"] });
    for (const result of [await buildProject(root), await checkProject(root)]) {
      expect(result.code).not.toBe(0);
      expect(repeated(result.report)).toEqual([CALIFORNIA]);
    }
  });

  it("refuses them at check of one file while another dashboard has errors", async () => {
    const { root } = await regionProject(
      { options: ["CA", "California", "TX"] },
      {
        "dashboards/z.yaml": {
          title: "Z",
          blocks: [{ type: "kpi", id: "k", metric: "no_such_metric" }],
        },
      },
    );
    for (const result of [
      await buildProject(root),
      await checkProject(root, ["dashboards/d.yaml"]),
    ]) {
      expect(result.code).not.toBe(0);
      expect(repeated(result.report)).toEqual([CALIFORNIA]);
    }
  });

  it("skips a filter the page does not show, as build does", async () => {
    const constant = metric({ type: "formula", expr: "1" });
    const map = { type: "map", id: "m", geo: "us-states", region: "state", value: "constant" };
    const unread = await regionProject(
      { options: ["CA", "California", "TX"] },
      {
        "metrics/constant.yaml": constant,
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: "2026-05-31", range: "last_30_days", compare: "none" },
          filters: [
            { type: "select", id: "state", column: "state", options: ["CA", "California", "TX"] },
          ],
          blocks: [{ type: "kpi", id: "k", metric: "constant" }, map],
        },
      },
    );
    const renamed = await regionProject(
      {},
      {
        "data/orders.csv":
          "ordered_at,channel,amount\n2026-05-02T12:00:00Z,Email,1\n2026-05-03T12:00:00Z,Paid,2\n",
        "metrics/constant.yaml": constant,
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: "2026-05-31", range: "last_30_days", compare: "none" },
          filters: [
            { type: "select", id: "state", column: "state", options: ["CA", "California", "TX"] },
            { type: "select", id: "channel", column: "channel" },
          ],
          blocks: [{ type: "kpi", id: "k", metric: "revenue" }, map],
        },
      },
    );
    const leftOut = await regionProject(
      { options: ["CA", "California", "TX"] },
      {
        "metrics/revenue.yaml": metric({
          type: "aggregate",
          time: "ordered_at",
          table: "orders",
          aggregate: "sum",
          column: "amount",
          trailing: { days: 30 },
        }),
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: "2026-05-31", range: "last_30_days", compare: "none" },
          filters: [
            { type: "select", id: "state", column: "state", options: ["CA", "California", "TX"] },
          ],
          blocks: [
            { type: "text", id: "intro", markdown: "Static introduction" },
            { type: "map", id: "m", geo: "us-states", region: "state", value: "revenue" },
          ],
        },
      },
    );
    for (const { root } of [unread, renamed, leftOut]) {
      for (const result of [await buildProject(root), await checkProject(root)]) {
        expect(repeated(result.report)).toEqual([]);
        expect(result.code).toBe(0);
      }
    }
  });

  it("reports only the duplicate id when two filters share it, as build does", async () => {
    const { root } = await regionProject(
      {},
      {
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: "2026-05-31", range: "last_30_days", compare: "none" },
          filters: [
            { type: "select", id: "state", column: "state", options: ["TX", "NY"] },
            { type: "select", id: "state", column: "state", options: ["CA", "California", "TX"] },
          ],
          blocks: [
            { type: "kpi", id: "k", metric: "revenue" },
            { type: "map", id: "m", geo: "us-states", region: "state", value: "revenue" },
          ],
        },
      },
    );
    for (const result of [await buildProject(root), await checkProject(root)]) {
      expect(result.code).not.toBe(0);
      expect(
        (result.report as { diagnostics: Diagnostic[] }).diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => [d.code, d.pointer]),
      ).toEqual([["HM2008", "/filters/1/id"]]);
    }
  });

  it("refuses them at build when the filter would also make too many combinations", async () => {
    const { root } = await regionProject({
      multiple: true,
      options: ["CA", "California", "TX", "NY", "WA", "OR", "NV", "AZ", "UT", "CO"],
    });
    for (const result of [await buildProject(root), await checkProject(root)]) {
      expect(result.code).not.toBe(0);
      expect(repeated(result.report)).toEqual([CALIFORNIA]);
    }
  });
});

describe("select filter on a report", () => {
  const REPORT = [
    "---",
    "title: R",
    "period: { asOf: 2026-05-31, range: last_30_days, compare: none }",
    "filters:",
    "  - type: select",
    "    id: channel",
    "    column: channel",
    "    options: [Email, Social, Paid]",
    "---",
    "",
    "Visits came to {{visits}}.",
    "",
    "```hatchmark",
    "type: kpi",
    "id: revenue_kpi",
    "metric: revenue",
    "```",
    "",
    "---",
    "",
    "```hatchmark",
    "type: line",
    "id: revenue_line",
    "metrics: [revenue]",
    "grain: week",
    "```",
    "",
    "```hatchmark",
    "type: line",
    "id: visits_line",
    "metrics: [visits]",
    "grain: week",
    "```",
    "",
  ].join("\n");

  it("puts the control above the first block it filters, banding the blocks up to the last", async () => {
    const { root } = await project([], REPORT);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const html = await readFile(path.join(root, "dist", "r", "index.html"), "utf8");
    const at = (text: string) => html.indexOf(text);
    const band = at(
      '<div class="hm-band"><div class="hm-band-controls" data-hm-filter-band="channel">',
    );
    const revenueLine = at('aria-labelledby="hm-revenue_line-t"');
    const visitsLine = at('aria-labelledby="hm-visits_line-t"');
    expect(at("Visits came to")).toBeGreaterThan(-1);
    expect(band).toBeGreaterThan(at("Visits came to"));
    expect(band).toBeLessThan(revenueLine);
    expect(html.slice(band, revenueLine)).toContain('role="radiogroup" aria-label="Channel"');
    expect(html.slice(band, revenueLine)).toContain('<section class="hm-grid hm-break">');
    expect(html.slice(revenueLine, visitsLine)).toContain(
      '</section></div><section class="hm-grid">',
    );
    expect(html.match(/class="hm-select hm-select-seg"/g)).toHaveLength(1);
    expect(html.slice(at('<header class="hm-header">'), at("<main"))).not.toContain(
      "data-hm-select",
    );
    const data = embedded(html);
    const revenue = (key: string) =>
      (
        data?.states[stateKey([[key]], "")]?.data.blocks.find((b) => b.id === "revenue_kpi") as
          | { value?: number }
          | undefined
      )?.value;
    for (const channel of CHANNELS) expect(revenue(channel)).toBe(sumWhere(channel));
  });

  it("starts the printed page at the control when the band starts one", async () => {
    const broken = REPORT.replace("\n\n---\n\n", "\n\n").replace(
      "Visits came to {{visits}}.\n",
      "Visits came to {{visits}}.\n\n---\n",
    );
    const { root } = await project([], broken);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const html = await readFile(path.join(root, "dist", "r", "index.html"), "utf8");
    expect(html).toContain(
      '<div class="hm-band hm-break"><div class="hm-band-controls" data-hm-filter-band="channel">',
    );
    expect(html).not.toContain('<section class="hm-grid hm-break">');
  });
});
