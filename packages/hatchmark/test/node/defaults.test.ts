import { periodCaption } from "@hatchmark/render/period.js";
import { afterAll, describe, expect, it } from "vitest";
import { explainDefaults, type LineData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const DAYS: string[] = [];
for (let t = Date.UTC(2024, 0, 1, 12); t <= Date.UTC(2026, 11, 31, 12); t += 86_400_000) {
  DAYS.push(new Date(t).toISOString());
}

const GRAINS: unknown[] = [
  { unit: "week", anchor: "monday" },
  { unit: "week", anchor: "sunday" },
  "month",
  "quarter",
  { unit: "year", anchor: "07-01" },
];
const AS_OF = ["2026-11-27", "2026-03-01", "2026-01-01", "2026-07-15"];
const RANGES: unknown[] = [
  "last_30_days",
  "last_90_days",
  "year_to_date",
  "last_12_months",
  { last: 10, unit: "week" },
];

const day = (date: string, weekday: boolean, asOf: string) =>
  new Date(`${date}T00:00:00Z`)
    .toLocaleDateString("en-US", {
      ...(weekday ? { weekday: "short" } : {}),
      ...(date.slice(0, 4) === asOf.slice(0, 4) ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    })
    .replace(/^(\w{3}),/, "$1");

describe("the edges note names the window the engine compiles (HM4040)", () => {
  it.each(AS_OF.flatMap((asOf) => RANGES.map((range) => [asOf, range] as const)))(
    "as of %s, %j",
    async (asOf, range) => {
      const fixture = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Defaults",
          timezone: "UTC",
          sources: { orders: { type: "csv", path: "orders.csv" } },
        },
        "orders.csv": `at,v\n${DAYS.map((d) => `${d},1`).join("\n")}\n`,
        "metrics/orders.yaml": metric({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "v",
          time: "at",
        }),
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf, range, compare: "none" },
          blocks: GRAINS.flatMap((grain, i) => [
            { type: "line", id: `s${i}`, metrics: ["orders"], grain },
            { type: "line", id: `c${i}`, metrics: ["orders"], grain, edges: "clip" },
          ]),
        },
      });
      const notes = explainDefaults(fixture.project).filter((d) =>
        d.message.startsWith("uses edges"),
      );
      const { data } = await run(fixture.root, fixture.project, "d");
      if (data === undefined) throw new Error("the dashboard did not build");
      const axis = (id: string) => {
        const a = (data.blocks.find((b) => b.id === id) as LineData).axis;
        if (a.kind !== "time") throw new Error("expected a time axis");
        return a;
      };
      expect(notes.map((d) => d.pointer)).toEqual(GRAINS.map((_, i) => `/blocks/${2 * i}/grain`));
      GRAINS.forEach((grain, i) => {
        const first = axis(`s${i}`).buckets[0] as string;
        const start = axis(`c${i}`).window.start;
        const unit = typeof grain === "string" ? grain : (grain as { unit: string }).unit;
        const message = notes[i]?.message;
        if (first < start) {
          expect(message, `block s${i}`).toBe(
            `uses edges: snap: the first ${unit} starts on ${day(first, unit === "week", asOf)}, before the range starts on ${day(start, false, asOf)}`,
          );
        } else {
          expect(first, `block s${i}`).toBe(start);
          expect(message, `block s${i}`).toBe(
            `uses edges: snap: the first ${unit} starts at the start of the ${unit} that holds the range start`,
          );
        }
      });
    },
  );
});

describe("a project without a currency", () => {
  it("shows currency metrics in USD unless the metric sets its own", async () => {
    const { currency: _, ...defaults } = PROJECT_DEFAULTS;
    const amount = {
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "v",
      time: "at",
    };
    const fixture = await writeProject({
      "hatchmark.yaml": {
        ...defaults,
        name: "Defaults",
        sources: { orders: { type: "csv", path: "orders.csv" } },
      },
      "orders.csv": `at,v\n${DAYS.map((d) => `${d},1`).join("\n")}\n`,
      "metrics/revenue.yaml": metric(amount, { type: "currency" }),
      "metrics/euros.yaml": metric(amount, { type: "currency", currency: "EUR" }),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "2026-11-27", range: "last_30_days", compare: "none" },
        blocks: [
          { type: "kpi", id: "r", metric: "revenue" },
          { type: "kpi", id: "e", metric: "euros" },
        ],
      },
    });
    expect(fixture.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const { data } = await run(fixture.root, fixture.project, "d");
    expect(data?.currency).toBe("USD");
    expect(data?.metrics.revenue?.format).toEqual({ type: "currency", currency: "USD" });
    expect(data?.metrics.euros?.format).toEqual({ type: "currency", currency: "EUR" });
    expect(data?.currencies).toEqual(["USD", "EUR"]);
  });
});

describe("the currencies a page shows", () => {
  it("count amounts, not percentage changes of an amount", async () => {
    const amount = {
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "v",
      time: "at",
    };
    const page = (blocks: unknown[]) => ({
      title: "D",
      period: { asOf: "2026-11-27", range: "last_complete_month", compare: "previous_period" },
      blocks,
    });
    const fixture = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        currency: "GBP",
        name: "Currencies",
        sources: { orders: { type: "csv", path: "orders.csv" } },
      },
      "orders.csv": `at,v\n${DAYS.map((d) => `${d},1`).join("\n")}\n`,
      "metrics/revenue.yaml": metric(amount, { type: "currency" }),
      "metrics/fees.yaml": metric(amount, { type: "currency", currency: "GBP" }),
      "metrics/euros.yaml": metric(amount, { type: "currency", currency: "EUR" }),
      "metrics/orders.yaml": metric({ ...amount, aggregate: "count", column: undefined }),
      "dashboards/percent.yaml": page([
        { type: "text", markdown: "Revenue changed {{revenue.change_pct}}." },
      ]),
      "dashboards/text_mix.yaml": page([
        { type: "text", markdown: "Revenue changed {{revenue.change_pct}}; costs were {{euros}}." },
      ]),
      "dashboards/mixed.yaml": page([
        { type: "kpi", id: "r", metric: "revenue" },
        { type: "kpi", id: "e", metric: "euros" },
        { type: "kpi", id: "f", metric: "fees" },
        { type: "text", markdown: "Revenue was {{revenue}}, {{revenue.change}} on the month." },
      ]),
      "dashboards/counts.yaml": page([
        { type: "kpi", id: "o", metric: "orders" },
        { type: "text", markdown: "{{orders}} orders, {{orders.change_pct}} on the month." },
      ]),
    });
    expect(fixture.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const shown = async (name: string) => {
      const { data } = await run(fixture.root, fixture.project, name);
      if (data === undefined) throw new Error(`${name} did not build`);
      return data;
    };
    const percent = await shown("percent");
    expect(percent.currencies).toBeUndefined();
    expect(percent.metrics.revenue?.format).toEqual({ type: "currency", currency: "GBP" });
    expect(periodCaption(percent)).toBe("Oct 2026 compared with Sep 2026");
    expect((await shown("text_mix")).currencies).toEqual(["EUR"]);
    const mixed = await shown("mixed");
    expect(mixed.currencies).toEqual(["GBP", "EUR"]);
    expect(periodCaption(mixed)).toBe("Oct 2026 compared with Sep 2026 \u00B7 GBP, EUR");
    expect((await shown("counts")).currencies).toBeUndefined();
  });
});
