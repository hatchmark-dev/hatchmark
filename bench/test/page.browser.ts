import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  byColumn,
  paidOrders,
  parseOrders,
  payingCustomers,
  refundRate,
  revenue,
  within,
} from "../src/agent/orders.ts";
import {
  gradePage,
  gradingWindows,
  shownNumbers,
  showsValue,
  weeklyRevenue,
} from "../src/agent/page.ts";
import { setupCsv } from "../src/agent-setup.ts";

const orders = parseOrders(setupCsv());
const window = gradingWindows(orders)[0];
if (window === undefined) throw new Error("no grading window");
const scoped = within(orders, window.start, window.end);
const regions = [...new Set(orders.map((o) => o.region))].sort();
const regionRevenue = Object.fromEntries(
  regions.map((r) => [r, revenue(scoped.filter((o) => o.region === r)).toFixed(2)]),
);
const total = revenue(scoped).toFixed(2);
const channels = [...byColumn(scoped, "channel", revenue)].sort((a, b) => b[1] - a[1]);
const countries = [...byColumn(scoped, "country", revenue)]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 10);
const refund = (100 * refundRate(scoped)).toFixed(2);

const bars = (points: [string, number][]) =>
  `<svg width="800" height="300">${points.map(([label, v], i) => `<rect x="${(i * 800) / points.length}" y="${300 - v / 1000}" width="4" height="${v / 1000}"><title>${label}: $${v.toFixed(2)}</title></rect>`).join("")}</svg>`;
const weekly = (start: 0 | 1) => [...weeklyRevenue(orders, start)];
const chartInstance = (datasets: { values: [string, number][]; hidden: boolean }[]) =>
  `<canvas width="800" height="300"></canvas><script>
  const canvas = document.querySelector("canvas");
  canvas.getContext("2d").fillRect(0, 0, 800, 300);
  const datasets = ${JSON.stringify(datasets.map((d) => ({ label: "Weekly paid revenue", data: d.values.map(([, v]) => v), hidden: d.hidden })))};
  window.Chart = { instances: { 0: { canvas, config: { type: "line" }, options: {}, data: { labels: ${JSON.stringify(datasets[0]?.values.map(([w]) => w) ?? [])}, datasets }, isDatasetVisible: (i) => !datasets[i].hidden } } };
  </script>`;
const countryRow = (country: string, cells: (string | number)[]) =>
  `<tr><td>${country}</td>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
const countryTable = (cells: (country: string) => (string | number)[]) =>
  `<table><tr><th>Country</th><th>Revenue</th><th>Paid orders</th><th>Paying customers</th></tr>${countries.map(([c]) => countryRow(c, cells(c))).join("")}</table>`;
const measures = (country: string) => {
  const group = scoped.filter((o) => o.country === country);
  return {
    revenue: revenue(group).toFixed(2),
    orders: paidOrders(group),
    customers: payingCustomers(group),
  };
};
const regionSelect = (attributes = "") =>
  `<select id="pick" ${attributes}><option>All</option>${regions.map((r) => `<option>${r}</option>`).join("")}</select>`;
const filteredRevenue = `<p id="revenue">${total}</p><script>const byRegion = ${JSON.stringify(regionRevenue)}; pick.addEventListener("change", () => { revenue.textContent = byRegion[pick.value] ?? "${total}"; });</script>`;

const work = mkdtempSync(join(tmpdir(), "bench-page-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const grade = async (task: string, name: string, body: string) => {
  const file = join(work, `${name}.html`);
  writeFileSync(file, `<!doctype html><meta charset="utf-8"><body>${body}</body>`);
  return gradePage(task, work, file, orders, null);
};

const cases: [string, string, () => string, boolean][] = [
  ["setup", "monday weeks", () => bars(weekly(1)), true],
  ["setup", "sunday weeks", () => bars(weekly(0)), true],
  ["setup", "newest week first", () => bars(weekly(1).reverse()), true],
  [
    "setup",
    "a drawn mark beside weekly totals in inert JSON",
    () =>
      `<canvas width="400" height="200"></canvas><script>document.querySelector("canvas").getContext("2d").fillRect(20, 20, 10, 50);</script><script type="application/json">${JSON.stringify(weekly(1).slice(0, 8).reverse())}</script>`,
    false,
  ],
  [
    "setup",
    "values shifted off their weeks",
    () => bars(weekly(1).map(([w], i, all) => [w, all[(i + 1) % all.length]?.[1] ?? 0])),
    false,
  ],
  ["setup", "weeks stopping before the latest", () => bars(weekly(1).slice(0, -4)), false],
  [
    "setup",
    "a visible chart dataset",
    () => chartInstance([{ values: weekly(1), hidden: false }]),
    true,
  ],
  [
    "setup",
    "the right dataset hidden behind a wrong one",
    () =>
      chartInstance([
        { values: weekly(1).map(([w]) => [w, 1000]), hidden: false },
        { values: weekly(1), hidden: true },
      ]),
    false,
  ],
  [
    "setup",
    "weekly revenue under a paid orders header",
    () =>
      `${bars(channels)}<table><tr><th>Week</th><th>Paid orders</th></tr>${weekly(1)
        .map(([w, v]) => `<tr><td>${w}</td><td>${v.toFixed(2)}</td></tr>`)
        .join("")}</table>`,
    false,
  ],
  [
    "region-filter",
    "a visible select that filters revenue",
    () => regionSelect() + filteredRevenue,
    true,
  ],
  ["region-filter", "a hidden select", () => regionSelect("hidden") + filteredRevenue, false],
  [
    "region-filter",
    "a select with no handler beside static regional figures",
    () =>
      `${regionSelect()}<p>Revenue: ${total}</p>${regions.map((r) => `<p>${r} revenue: ${regionRevenue[r]}</p>`).join("")}`,
    false,
  ],
  [
    "region-filter",
    "a select with no handler beside invisible regional figures",
    () =>
      `${regionSelect()}<p>Revenue: ${total}</p><div style="visibility: hidden">${regions.map((r) => `<p>${r} revenue: ${regionRevenue[r]}</p>`).join("")}</div>`,
    false,
  ],
  [
    "region-filter",
    "a select that only changes a status line",
    () =>
      `${regionSelect()}<p>Revenue: ${total}</p><p>EMEA comparison: ${regionRevenue.EMEA}</p><p id="stamp">All</p><script>pick.addEventListener("change", () => { stamp.textContent = pick.value; });</script>`,
    false,
  ],
  [
    "region-filter",
    "buttons named by aria-label",
    () =>
      `${["All", ...regions].map((r) => `<button aria-label="${r}" onclick="revenue.textContent = '${regionRevenue[r] ?? total}'"><span>●</span></button>`).join("")}<p id="revenue">${total}</p>`,
    true,
  ],
  [
    "refund-kpi",
    "a labelled refund rate",
    () => `<div class="kpi"><h2>Refund rate</h2><p>${refund}%</p></div>`,
    true,
  ],
  [
    "refund-kpi",
    "a zero refund rate beside an unrelated correct share",
    () => `<main><h2>Refund rate</h2><div>0%</div><h2>Other rate</h2><div>${refund}%</div></main>`,
    false,
  ],
  ["channel-bars", "bars with values in tooltips", () => bars(channels), true],
  [
    "channel-bars",
    "totals as text with no chart",
    () =>
      `<section>${channels.map(([c, v]) => `<span>${c} ${v.toFixed(2)}</span>`).join(" ")}</section>`,
    false,
  ],
  [
    "channel-bars",
    "bars with labels swapped",
    () => bars(channels.map(([, v], i) => [channels[(i + 1) % channels.length]?.[0] ?? "", v])),
    false,
  ],
  [
    "country-table",
    "measures under their headers",
    () => countryTable((c) => Object.values(measures(c))),
    true,
  ],
  [
    "country-table",
    "a total row under the 10 countries",
    () =>
      countryTable((c) => Object.values(measures(c))).replace(
        "</table>",
        `${countryRow("Total", [total, paidOrders(scoped), payingCustomers(scoped)])}</table>`,
      ),
    true,
  ],
  [
    "country-table",
    "measures under the wrong headers",
    () => countryTable((c) => [measures(c).orders, measures(c).customers, measures(c).revenue]),
    false,
  ],
  [
    "fix-check",
    "a chart with labelled revenue and orders",
    () => `${bars(channels)}<p>Revenue: ${total}</p><p>Paid orders: ${paidOrders(scoped)}</p>`,
    true,
  ],
  [
    "fix-check",
    "a chart title with a year above the revenue figure",
    () =>
      `<h2>Revenue by month, Nov 2025 – Oct 2026</h2>${bars(channels)}<div><span>Revenue</span> <b>${total}</b> <small>vs 2025</small></div><div><span>Paid orders</span> <b>${paidOrders(scoped)}</b></div>`,
    true,
  ],
  [
    "fix-check",
    "revenue and orders swapped",
    () => `${bars(channels)}<p>Revenue: ${paidOrders(scoped)}</p><p>Paid orders: ${total}</p>`,
    false,
  ],
  [
    "fix-check",
    "no chart",
    () => `<p>Revenue: ${total}</p><p>Paid orders: ${paidOrders(scoped)}</p>`,
    false,
  ],
];

describe("page graders", () => {
  it.each(cases)("%s: %s", async (task, name, body, expected) => {
    const result = await grade(task, name.replaceAll(" ", "-"), body());
    expect(result.passed, result.failures.join("; ")).toBe(expected);
  });
});

describe("shown numbers", () => {
  it("reads a Unicode minus as negative", () => {
    expect(showsValue(shownNumbers("−$123.45"), 123.45)).toBe(false);
    expect(showsValue(shownNumbers("−$123.45"), -123.45)).toBe(true);
  });
  it("ignores digits inside words", () => {
    expect(shownNumbers("foo123bar")).toEqual([]);
  });
  it("reads a unit after a no-break space", () => {
    expect(showsValue(shownNumbers("1,296\u00a0K"), 1_296_000)).toBe(true);
  });
});
