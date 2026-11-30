import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, KpiData, LineData, TextData } from "../../src/compiler/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function orders(): string {
  const rand = random(2026);
  const lines = ["order_id,ordered_at,channel,status,amount,customer_id"];
  for (let i = 0; i < 900; i++) {
    const month = rand() < 0.5 ? "05" : "06";
    const day = String(1 + Math.floor(rand() * 28)).padStart(2, "0");
    const hour = String(Math.floor(rand() * 24)).padStart(2, "0");
    const channel = rand() < 0.6 ? "Online store" : rand() < 0.5 ? "Marketplace" : "";
    const status = rand() < 0.12 ? "refunded" : "paid";
    const amount = (12 + rand() * 240).toFixed(2);
    lines.push(
      `${i},2026-${month}-${day}T${hour}:30:00Z,${channel},${status},${amount},c${Math.floor(rand() * 150)}`,
    );
  }
  lines.push("9000,2026-07-01T12:00:00Z,Online store,paid,40.00,c1");
  return `${lines.join("\n")}\n`;
}

const usd = { type: "currency", currency: "USD" };
const base = { type: "aggregate", table: "orders", time: "ordered_at" };
const METRICS = {
  revenue: metric(
    {
      ...base,
      label: "Revenue",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    },
    usd,
  ),
  orders: metric({ ...base, label: "Orders", aggregate: "count" }),
  refunded: metric({
    ...base,
    label: "Refunded orders",
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "refunded" }],
  }),
  refund_rate: metric(
    { label: "Refund rate", type: "ratio", numerator: "refunded", denominator: "orders" },
    { type: "percent", decimals: 1 },
  ),
  customers: metric({
    ...base,
    label: "Customers",
    aggregate: "count_distinct",
    column: "customer_id",
  }),
};

const NOTES = [
  "- Revenue was **{{revenue}}**, {{revenue.change}} ({{revenue.change_pct}}) on {{revenue.previous}}.",
  "- {{customers}} customers placed {{orders}} orders.",
  "- The refund rate moved {{refund_rate.change_pct}} to {{refund_rate}}.",
].join("\n");

const NOTE_BULLETS = Array.from(
  { length: 6 },
  (_, i) =>
    `- Point ${i + 1}: revenue moved as the catalog reached more stores in the West, orders held.`,
).join("\n");

const PERIOD = {
  asOf: "2026-07-01",
  range: { last_complete: "month" },
  compare: "previous_period",
};
const blocks = [
  { type: "text", id: "lede", style: "lede", markdown: "Revenue: {{revenue}}." },
  { type: "kpi", id: "k_revenue", metric: "revenue" },
  { type: "kpi", id: "k_customers", metric: "customers" },
  { type: "kpi", id: "k_refunds", metric: "refund_rate" },
  { type: "text", id: "notes", markdown: NOTES },
  { type: "text", id: "plain", markdown: "No numbers here." },
];
const CSV = orders();
const JUNE_ORDERS = CSV.split("\n")
  .slice(1)
  .filter((line) => {
    const at = Date.parse(line.split(",")[1] ?? "");
    return at >= Date.parse("2026-06-01T04:00:00Z") && at < Date.parse("2026-07-01T04:00:00Z");
  }).length;

const DASHBOARDS = {
  notes: { title: "Notes", period: PERIOD, blocks },
  typed: {
    title: "Typed",
    period: PERIOD,
    blocks: [
      { type: "kpi", id: "k_orders", metric: "orders" },
      {
        type: "text",
        id: "typed",
        markdown: `We took ${JUNE_ORDERS.toLocaleString("en-US")} orders in June 2026, across 3 channels.`,
      },
    ],
  },
  beside_table: {
    title: "Beside a table",
    period: PERIOD,
    blocks: [
      { type: "table", id: "by_channel", metrics: ["revenue"], by: ["channel"], span: 8 },
      {
        type: "text",
        id: "long",
        title: "Notes",
        span: 4,
        markdown: Array.from(
          { length: 5 },
          (_, i) =>
            `- Point ${i + 1}: revenue moved as the spring catalog reached more stores in the West and the Midwest, while orders held steady.`,
        ).join("\n"),
      },
      { type: "table", id: "short_by_channel", metrics: ["revenue"], by: ["channel"], span: 8 },
      { type: "text", id: "short", span: 4, markdown: "Online leads." },
    ],
  },
  bar_list_row: {
    title: "Table, note and bar list",
    period: PERIOD,
    blocks: [
      { type: "table", id: "by_channel", metrics: ["revenue"], by: ["channel"], span: 4 },
      {
        type: "text",
        id: "long",
        title: "Notes",
        span: 4,
        markdown: Array.from(
          { length: 5 },
          (_, i) =>
            `- Point ${i + 1}: revenue moved as the spring catalog reached more stores in the West and the Midwest, while orders held steady.`,
        ).join("\n"),
      },
      { type: "bar_list", id: "top_channels", metric: "revenue", by: "channel", span: 4 },
    ],
  },
  kpi_table: {
    title: "KPI, note and table",
    period: PERIOD,
    blocks: [
      { type: "kpi", id: "k_revenue", metric: "revenue", span: 3 },
      {
        type: "text",
        id: "beside",
        title: "Notes",
        span: 4,
        markdown: "Revenue held steady across the West, while orders rose in the Midwest.",
      },
      { type: "table", id: "by_channel", metrics: ["revenue"], by: ["channel"], span: 5 },
    ],
  },
  breaks: {
    title: "Paragraph breaks",
    period: PERIOD,
    blocks: [
      {
        type: "text",
        id: "crlf",
        markdown: "Use [ when editing.\r\n\r\nThe figure was ]({{orders}}).",
      },
      {
        type: "text",
        id: "nbsp",
        markdown: "Use [ when editing.\n\u00A0\nThe figure was ]({{orders}}).",
      },
    ],
  },
  empty_split: {
    title: "Empty split charts beside a table",
    period: { asOf: "2027-03-15", range: "month_to_date", compare: "none" },
    blocks: [
      {
        type: "line",
        id: "split_line",
        metrics: ["revenue"],
        grain: "day",
        split: "channel",
        height: "compact",
        span: 4,
      },
      {
        type: "text",
        id: "line_note",
        span: 4,
        title: "Notes",
        markdown: NOTE_BULLETS,
      },
      { type: "table", id: "line_table", metrics: ["revenue"], by: ["channel"], span: 4 },
      {
        type: "bar",
        id: "split_bar",
        metrics: ["revenue"],
        grain: "day",
        split: "channel",
        height: "compact",
        span: 4,
      },
      {
        type: "text",
        id: "bar_note",
        span: 4,
        title: "Notes",
        markdown: NOTE_BULLETS,
      },
      { type: "table", id: "bar_table", metrics: ["revenue"], by: ["channel"], span: 4 },
    ],
  },
  unshown: {
    title: "Unshown",
    period: PERIOD,
    blocks: [
      {
        type: "text",
        id: "unshown",
        markdown: `Growth {{orders.change_pct}} against a threshold of ${JUNE_ORDERS} points.`,
      },
      {
        type: "text",
        id: "shown",
        markdown: `{{orders.previous}} orders in May, and ${JUNE_ORDERS} is a threshold.`,
      },
    ],
  },
  filtered: {
    title: "Filtered",
    period: PERIOD,
    filters: [{ type: "select", id: "channel", column: "channel", default: "Marketplace" }],
    blocks,
  },
};

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "Notes",
  timezone: NY,
  sources: { orders: { type: "csv", path: "data/orders.csv" } },
};

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let notes: Awaited<ReturnType<typeof run>>;
let filtered: Awaited<ReturnType<typeof run>>;
let csv: string;

function find<T>(data: DashboardData | undefined, id: string): T {
  const found = data?.blocks.find((b) => b.id === id);
  if (found === undefined) throw new Error(`no block ${id}`);
  return found as T;
}

function close(actual: number | null | undefined, expected: number | null | undefined): void {
  if (expected === null || expected === undefined) {
    expect(actual ?? null).toBe(null);
    return;
  }
  expect(Math.abs((actual ?? Number.NaN) - expected)).toBeLessThanOrEqual(
    1e-9 * Math.max(1, Math.abs(expected)),
  );
}

async function month(start: string, end: string, where: string) {
  const local = `(ordered_at AT TIME ZONE '${NY}')`;
  const [row] = await oracle.rows(
    `SELECT CAST(sum(amount) FILTER (WHERE status = 'paid') AS DOUBLE) AS revenue,
            count(*) AS orders,
            count(*) FILTER (WHERE status = 'refunded') AS refunded,
            count(DISTINCT customer_id) AS customers
     FROM read_csv('${csv}')
     WHERE ${local} >= TIMESTAMP '${start}' AND ${local} < TIMESTAMP '${end}' AND ${where}`,
  );
  const r = row as { revenue: number | null; orders: number; refunded: number; customers: number };
  return { ...r, refund_rate: r.orders === 0 ? null : r.refunded / r.orders };
}

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": CONFIG,
    "data/orders.csv": CSV,
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  csv = path.join(project.root, "data/orders.csv");
  notes = await run(project.root, project.project, "notes");
  filtered = await run(project.root, project.project, "filtered");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("text block values against a SQL oracle", () => {
  it("checks and builds without warnings", () => {
    expect(project.diagnostics).toEqual([]);
    expect(checkReferences(project.project)).toEqual([]);
    expect(notes.diagnostics).toEqual([]);
    expect(filtered.diagnostics).toEqual([]);
  });

  for (const [name, where] of [
    ["notes", "TRUE"],
    ["filtered", "channel = 'Marketplace'"],
  ] as const) {
    it(`${name}: every reference equals SQL over June and May, and the KPI of the same metric`, async () => {
      const data = name === "notes" ? notes.data : filtered.data;
      const june = await month("2026-06-01", "2026-07-01", where);
      const may = await month("2026-05-01", "2026-06-01", where);
      const text = find<TextData>(data, "notes");
      expect(Object.keys(text.values)).toEqual(["revenue", "customers", "orders", "refund_rate"]);
      for (const metric of ["revenue", "customers", "orders", "refund_rate"] as const) {
        close(text.values[metric]?.value, june[metric]);
      }
      const revenue = text.values.revenue;
      const change = (june.revenue ?? 0) - (may.revenue ?? 0);
      close(revenue?.previousValue, may.revenue);
      close(revenue?.change, change);
      close(revenue?.changePct, change / Math.abs(may.revenue ?? 1));
      expect(revenue?.changeKind).toBe("relative");
      const rate = text.values.refund_rate;
      expect(rate?.changeKind).toBe("points");
      close(rate?.changePct, (june.refund_rate ?? 0) - (may.refund_rate ?? 0));
      expect(text.values.customers).not.toHaveProperty("previousValue");
      expect(text.values.orders).not.toHaveProperty("previousValue");
      for (const [id, metric] of [
        ["k_revenue", "revenue"],
        ["k_customers", "customers"],
        ["k_refunds", "refund_rate"],
      ] as const) {
        expect(text.values[metric]?.value).toBe(find<KpiData>(data, id).value);
      }
      const kpi = find<KpiData>(data, "k_revenue");
      expect([revenue?.previousValue, revenue?.change, revenue?.changePct]).toEqual([
        kpi.previousValue,
        kpi.change,
        kpi.changePct,
      ]);
    });
  }

  it("warns once when a plain number in the prose equals a value shown on the page", async () => {
    const typed = await run(project.root, project.project, "typed");
    expect(find<KpiData>(typed.data, "k_orders").value).toBe(JUNE_ORDERS);
    expect(typed.diagnostics.map((d) => [d.code, d.pointer, d.message])).toEqual([
      [
        "HM5054",
        "/blocks/1/markdown",
        `"${JUNE_ORDERS.toLocaleString("en-US")}" is typed into the text and equals orders on this page, so it will not follow the data or the filters`,
      ],
    ]);
  });

  it("HM5051 at build: a text card taller than the table beside it, once its rows are known", async () => {
    const built = await run(project.root, project.project, "beside_table");
    expect(built.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM5051", "/blocks/1/markdown"],
    ]);
    expect(built.diagnostics[0]?.message).toMatch(
      /^this text card is about 354 px tall at 1440 px beside the navigation, taller than the \d+ px cards in its row, so it stretches the row$/,
    );
  });

  it("HM5051 takes split from the spec, so an empty split chart still counts as data-dependent", async () => {
    const built = await run(project.root, project.project, "empty_split");
    const keys = find<LineData>(built.data, "split_line").series.map((s) => s.key);
    expect(keys.some((k) => k.includes(":"))).toBe(false);
    expect(built.diagnostics.filter((d) => d.code === "HM5051")).toEqual([]);
  });

  it("HM5051 stays silent beside a bar list, whose height build does not know", async () => {
    const built = await run(project.root, project.project, "bar_list_row");
    expect(built.diagnostics.filter((d) => d.code === "HM5051")).toEqual([]);
  });

  it("HM5051 stays silent when a taller card in the row sets its height", async () => {
    const built = await run(project.root, project.project, "kpi_table");
    expect(built.diagnostics.filter((d) => d.code === "HM5051")).toEqual([]);
  });

  it("plans and fills a reference after a CRLF or whitespace-only paragraph break", async () => {
    const built = await run(project.root, project.project, "breaks");
    for (const id of ["crlf", "nbsp"]) {
      expect(find<TextData>(built.data, id).values.orders?.value, id).toBe(JUNE_ORDERS);
    }
  });

  it("HM5054 compares typed numbers only with the values the page prints", async () => {
    const unshown = await run(project.root, project.project, "unshown");
    expect(unshown.diagnostics.map((d) => d.code)).toEqual([]);
  });

  it("carries style and markdown, and a text block without references reads nothing", () => {
    expect(find<TextData>(notes.data, "lede").style).toBe("lede");
    expect(find<TextData>(notes.data, "notes").style).toBe("note");
    expect(find<TextData>(notes.data, "plain")).toMatchObject({
      markdown: "No numbers here.",
      values: {},
    });
  });
});
