// biome-ignore-all lint/performance/useDomNodeTextContent: graders read innerText because it holds only the text a reader sees, which textContent does not
// biome-ignore-all lint/suspicious/noExplicitAny: Chart.js, ECharts and Plotly objects read inside the page ship no types to the grader
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, relative } from "node:path";
import { chromium, type Page } from "playwright";
import {
  byColumn,
  type Measure,
  type Order,
  paidOrders,
  payingCustomers,
  refundRate,
  revenue,
  within,
} from "./orders.ts";

export interface PageGrade {
  page: string;
  passed: boolean;
  failures: string[];
  mobileOverflow: boolean;
}

export interface Shown {
  value: number;
  tolerance: number;
  percent: boolean;
  index: number;
}

export interface Series {
  kind: string;
  source: "library" | "chart-table" | "marks" | "table";
  headers: string[];
  labels: string[];
  cells: (number | string)[][];
}

interface Window {
  start: string;
  end: string;
}

const UNITS: Record<string, number> = { K: 1e3, k: 1e3, M: 1e6, B: 1e9 };
const NUMBER =
  /(?<![\p{L}\p{N}.])([-−]?)\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:[\s ]?([KkMB%])(?!\p{L}))?(?![\p{L}\p{N}])/gu;

export function shownNumbers(text: string): Shown[] {
  const found: Shown[] = [];
  for (const m of text.matchAll(NUMBER)) {
    const [, sign = "", whole = "", fraction = "", suffix = ""] = m;
    const unit = UNITS[suffix] ?? 1;
    const digits = Number(`${whole.replaceAll(",", "")}.${fraction || "0"}`);
    found.push({
      value: (sign === "" ? digits : -digits) * unit,
      tolerance: 0.5 * 10 ** -fraction.length * unit + 1e-9,
      percent: suffix === "%",
      index: m.index ?? 0,
    });
  }
  return found;
}

export function showsValue(shown: readonly Shown[], value: number, percent = false): boolean {
  const target = percent ? value * 100 : value;
  return shown.some((s) => s.percent === percent && Math.abs(s.value - target) <= s.tolerance);
}

function cellMatches(cell: number | string | undefined, value: number, percent = false): boolean {
  if (cell === undefined) return false;
  if (typeof cell === "number")
    return Math.abs(cell - (percent ? value * 100 : value)) <= 0.5 + 1e-9;
  const first = shownNumbers(cell).find((s) => s.percent === percent);
  return (
    first !== undefined &&
    Math.abs(first.value - (percent ? value * 100 : value)) <= first.tolerance
  );
}

export function numberAfterLabel(text: string, label: RegExp, percent = false): Shown | null {
  const at = text.search(label);
  if (at < 0) return null;
  return shownNumbers(text).find((s) => s.index > at && s.percent === percent) ?? null;
}

const monthStart = (date: string, back: number) => {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - back);
  return d.toISOString().slice(0, 10);
};

export function gradingWindows(orders: readonly Order[]): Window[] {
  const latest =
    orders
      .map((o) => o.orderedAt)
      .sort()
      .at(-1) ?? "";
  return [
    { start: monthStart(latest, 11), end: monthStart(latest, -1) },
    { start: "", end: "\uffff" },
  ];
}

export function weeklyRevenue(orders: readonly Order[], weekStartsOn: 0 | 1): Map<string, number> {
  const weeks = new Map<string, number>();
  for (const o of orders) {
    if (o.status !== "paid") continue;
    const day = new Date(`${o.orderedAt.slice(0, 10)}T00:00:00Z`);
    const back = (day.getUTCDay() - weekStartsOn + 7) % 7;
    const week = new Date(day.getTime() - back * 864e5).toISOString().slice(0, 10);
    weeks.set(week, (weeks.get(week) ?? 0) + o.cents);
  }
  return new Map([...weeks].sort(([a], [b]) => a.localeCompare(b)).map(([w, c]) => [w, c / 100]));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function labelDates(label: string, years: readonly number[]): string[] {
  const iso = (y: number, m: number, d: number) => {
    const date = new Date(Date.UTC(y, m, d));
    return date.getUTCMonth() === m ? date.toISOString().slice(0, 10) : null;
  };
  const out = (y: number | null, m: number, d: number) =>
    (y === null ? years : [y])
      .map((year) => iso(year, m, d))
      .filter((x): x is string => x !== null);
  let m = label.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return out(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = label.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return out(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
  m = label.match(/\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?/);
  if (m && MONTHS.includes((m[1] ?? "").toLowerCase())) {
    return out(
      m[3] ? Number(m[3]) : null,
      MONTHS.indexOf((m[1] ?? "").toLowerCase()),
      Number(m[2]),
    );
  }
  m = label.match(/\b(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?(?:\s+(\d{4}))?/);
  if (m && MONTHS.includes((m[2] ?? "").toLowerCase())) {
    return out(
      m[3] ? Number(m[3]) : null,
      MONTHS.indexOf((m[2] ?? "").toLowerCase()),
      Number(m[1]),
    );
  }
  return [];
}

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".csv": "text/csv",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

function serve(root: string) {
  const base = normalize(root);
  const server = createServer((req, res) => {
    let file = normalize(
      join(base, decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname)),
    );
    if (!file.startsWith(base)) {
      res.writeHead(403).end();
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise<{ url: string; close(): void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

export async function seriesOf(page: Page): Promise<{ series: Series[]; charts: number }> {
  return page.evaluate(() => {
    const out: Series[] = [];
    const w = window as unknown as Record<string, any>;
    const visible = (el: Element) => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return (
        box.width > 2 && box.height > 2 && style.visibility !== "hidden" && style.display !== "none"
      );
    };
    const drawn = (el: Element) => {
      const box = el.getBoundingClientRect();
      if (box.width < 100 || box.height < 60 || !visible(el)) return false;
      if (el instanceof HTMLCanvasElement) {
        try {
          const data = el.getContext("2d")?.getImageData(0, 0, el.width, el.height).data ?? [];
          for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) return true;
          return false;
        } catch {
          return true;
        }
      }
      return el.querySelectorAll("path, rect, polyline, line, circle").length > 3;
    };
    const num = (v: any) => (typeof v === "number" ? v : Number(v?.y ?? v));
    try {
      for (const c of Object.values(w.Chart?.instances ?? {}) as any[]) {
        if (!drawn(c.canvas)) continue;
        const horizontal = c.options?.indexAxis === "y";
        const datasets = c.data?.datasets ?? [];
        const labels = (c.data?.labels ?? []).map(String);
        for (const [i, d] of datasets.entries()) {
          if (c.isDatasetVisible?.(i) === false) continue;
          out.push({
            kind: String(d.type ?? c.config?.type ?? ""),
            source: "library",
            headers: [String(d.label ?? "")],
            labels,
            cells: labels.map((_: string, i: number) => {
              const v = d.data?.[i];
              return [horizontal && typeof v === "object" ? Number(v.x) : num(v)];
            }),
          });
        }
      }
    } catch {}
    try {
      for (const el of document.querySelectorAll("[_echarts_instance_]")) {
        if (!drawn(el)) continue;
        const option = w.echarts.getInstanceByDom(el).getOption();
        const axis = [...(option.xAxis ?? []), ...(option.yAxis ?? [])].find(
          (a: any) => a.type === "category",
        );
        const labels = (axis?.data ?? []).map(String);
        for (const s of option.series ?? []) {
          out.push({
            kind: String(s.type),
            source: "library",
            headers: [String(s.name ?? "")],
            labels,
            cells: (s.data ?? []).map((v: any) => [num(v?.value ?? v)]),
          });
        }
      }
    } catch {}
    try {
      for (const el of document.querySelectorAll(".js-plotly-plot") as any) {
        if (!drawn(el)) continue;
        for (const t of el.data ?? []) {
          const horizontal = t.orientation === "h";
          const labels = ((horizontal ? t.y : t.x) ?? []).map(String);
          const values = ((horizontal ? t.x : t.y) ?? []).map(Number);
          out.push({
            kind: String(t.type ?? ""),
            source: "library",
            headers: [String(t.name ?? "")],
            labels,
            cells: values.map((v: number) => [v]),
          });
        }
      }
    } catch {}
    const tableSeries = (table: HTMLTableElement, kind: string, source: Series["source"]) => {
      const rows = [...table.querySelectorAll("tr")];
      const head = rows.find(
        (r) => r.querySelector("th") !== null && r.querySelector("td") === null,
      );
      const body = rows.filter((r) => r !== head && r.querySelector("td") !== null);
      const text = (c: Element) =>
        (c as HTMLElement).innerText?.trim() || c.textContent?.trim() || "";
      out.push({
        kind,
        source,
        headers: head ? [...head.children].map(text) : [],
        labels: body.map((r) => text(r.children[0] ?? r)),
        cells: body.map((r) => [...r.children].slice(1).map(text)),
      });
    };
    const charts = [...document.querySelectorAll("svg, canvas")].filter(drawn);
    for (const table of document.querySelectorAll("table")) {
      const described = charts.find((c) => {
        const ids = (c.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
        return ids.some((id) => document.getElementById(id)?.parentElement?.contains(table));
      });
      const figure = table.closest("figure");
      const sameFigure = figure ? charts.find((c) => figure.contains(c)) : undefined;
      const chart = described ?? sameFigure;
      if (chart) {
        const kind =
          chart.getAttribute("data-hm-kind") ??
          (chart.querySelectorAll("rect").length > 3 ? "bar" : "line");
        tableSeries(table, kind, "chart-table");
      } else if (visible(table)) {
        tableSeries(table, "table", "table");
      }
    }
    for (const svg of charts.filter((c) => c.tagName.toLowerCase() === "svg")) {
      const marks = [...svg.querySelectorAll("rect, path, circle")]
        .map((m) => ({
          tag: m.tagName.toLowerCase(),
          text: (
            m.querySelector("title")?.textContent ??
            m.getAttribute("aria-label") ??
            ""
          ).trim(),
        }))
        .filter((m) => m.text !== "");
      if (marks.length === 0) continue;
      const split = marks.map((m) => {
        const colon = m.text.match(/^(.*?\S)\s*:\s+(.*\d.*)$/s);
        if (colon) return { label: colon[1] ?? "", value: colon[2] ?? "" };
        const at = m.text.search(/[-−$]?\d/);
        return at <= 0
          ? null
          : { label: m.text.slice(0, at).trim().replace(/[:,]$/, ""), value: m.text.slice(at) };
      });
      if (split.some((s) => s === null)) continue;
      out.push({
        kind: marks.every((m) => m.tag === "rect") ? "bar" : "line",
        source: "marks",
        headers: [],
        labels: split.map((s) => s?.label ?? ""),
        cells: split.map((s) => [s?.value ?? ""]),
      });
    }
    return { series: out, charts: charts.length };
  });
}

function checkWeekly(series: readonly Series[], orders: readonly Order[]) {
  const years = [...new Set(orders.map((o) => Number(o.orderedAt.slice(0, 4))))];
  for (const s of series) {
    if (s.labels.length < 8) continue;
    const named = s.headers
      .slice(1)
      .findIndex((h) => /revenue|sales/i.test(h) && !/refund/i.test(h));
    if ((s.source === "table" || s.source === "chart-table") && named < 0) continue;
    const column = Math.max(0, named);
    for (const start of [1, 0] as const) {
      const weeks = [...weeklyRevenue(orders, start)];
      const shows = (i: number, w: number) =>
        cellMatches(s.cells[i]?.[column], weeks[w]?.[1] ?? Number.NaN);
      const weekOf = (date: string) =>
        weeks.findIndex(
          ([w]) =>
            date >= w &&
            date <= new Date(Date.parse(`${w}T00:00:00Z`) + 6 * 864e5).toISOString().slice(0, 10),
        );
      for (const step of [1, -1]) {
        const picked: number[] = [];
        for (const [i, label] of s.labels.entries()) {
          const previous = picked.at(-1);
          const pick = labelDates(label, years)
            .map(weekOf)
            .find((w) => w >= 0 && (previous === undefined ? shows(i, w) : w === previous + step));
          if (pick === undefined || !shows(i, pick)) break;
          picked.push(pick);
        }
        if (picked.length === s.labels.length && picked.some((w) => w >= weeks.length - 2))
          return null;
      }
    }
  }
  return "no chart or table shows weekly paid revenue up to one of the latest two weeks in date order, every point matching its week";
}

function descending(values: Map<string, number>): string[] {
  return [...values].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

function checkChannelBars(series: readonly Series[], orders: readonly Order[], windows: Window[]) {
  for (const w of windows) {
    const totals = byColumn(within(orders, w.start, w.end), "channel", revenue);
    const order = descending(totals);
    for (const s of series) {
      if (s.source === "table" || !/bar/i.test(s.kind)) continue;
      if (s.labels.join("\n") !== order.join("\n")) continue;
      if (s.labels.every((l, i) => cellMatches(s.cells[i]?.[0], totals.get(l) ?? Number.NaN)))
        return null;
    }
  }
  return "no bar chart shows every channel's paid revenue, largest first";
}

function checkCountryTable(series: readonly Series[], orders: readonly Order[], windows: Window[]) {
  const columns: [RegExp, Measure][] = [
    [/revenue|sales/i, revenue],
    [/^(?!.*customer).*orders?/i, paidOrders],
    [/customer/i, payingCustomers],
  ];
  for (const s of series) {
    if (s.source !== "table") continue;
    const labelAt = Math.max(
      0,
      s.headers.findIndex((h) => /country/i.test(h)),
    );
    const rows = s.labels
      .map((l, i) => [l, ...(s.cells[i] ?? [])].map(String))
      .filter((r) => !/^\s*(grand\s+)?total\b/i.test(r[labelAt] ?? ""));
    if (rows.length !== 10) continue;
    const labels = rows.map((r) => r[labelAt] ?? "");
    const at = columns.map(([re]) => s.headers.findIndex((h, i) => i !== labelAt && re.test(h)));
    if (at.some((i) => i < 0)) continue;
    for (const w of windows) {
      const scoped = within(orders, w.start, w.end);
      const top = descending(byColumn(scoped, "country", revenue)).slice(0, 10);
      if (labels.map((l) => l.trim()).join("\n") !== top.join("\n")) continue;
      const ok = labels.every((country, row) =>
        columns.every(([, measure], c) =>
          cellMatches(
            rows[row]?.[at[c] ?? -1],
            byColumn(scoped, "country", measure).get(country.trim()) ?? Number.NaN,
          ),
        ),
      );
      if (ok) return null;
    }
  }
  return "no table of the 10 countries with the most paid revenue, with revenue, paid orders and paying customers under their own headers";
}

interface Labelled {
  path: string;
  text: string;
}

async function labelledTexts(page: Page, pattern: string): Promise<Labelled[]> {
  return page.evaluate((source) => {
    const pathOf = (el: Element): string =>
      el.parentElement === null
        ? el.tagName
        : `${pathOf(el.parentElement)}>${[...el.parentElement.children].indexOf(el)}`;
    const re = new RegExp(source, "i");
    const named = (el: Element) =>
      re.test(el.id) ||
      re.test(el.getAttribute("class") ?? "") ||
      re.test(el.getAttribute("aria-label") ?? "");
    return [...document.querySelectorAll<HTMLElement>("body *")]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return (
          box.width > 2 &&
          box.height > 2 &&
          el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          el.closest("table, svg, canvas, figure") === null
        );
      })
      .map((el) => ({ el, text: el.innerText ?? "" }))
      .filter(({ el, text }) => text.length < 300 && (re.test(text) || named(el)))
      .sort((a, b) => a.text.length - b.text.length)
      .map(({ el, text }) => ({
        path: pathOf(el),
        text: re.test(text) ? text : `${source} ${text}`,
      }));
  }, pattern);
}

async function labelledValues(
  page: Page,
  label: string,
  percent = false,
): Promise<{ path: string; shown: Shown }[]> {
  return (await labelledTexts(page, label)).flatMap(({ path, text }) => {
    const shown = numberAfterLabel(text, new RegExp(label, "i"), percent);
    return shown === null ? [] : [{ path, shown }];
  });
}

async function kpiValues(page: Page, label: string, percent = false): Promise<Shown[]> {
  return (await labelledValues(page, label, percent)).map(({ shown }) => shown);
}

async function choose(page: Page, regions: readonly string[], choice: string): Promise<boolean> {
  for (const select of await page.locator("select").all()) {
    if (!(await select.isVisible())) continue;
    const labels = (await select.locator("option").allInnerTexts()).map((t) => t.trim());
    if (!regions.every((r) => labels.includes(r))) continue;
    const option = labels.find((l) => (choice === "" ? /^all/i.test(l) : l === choice));
    if (option === undefined) return false;
    await select.selectOption({ label: option });
    return true;
  }
  const name = choice === "" ? /^all\b/i : new RegExp(`^${choice}$`);
  for (const role of [
    "button",
    "radio",
    "tab",
    "option",
    "menuitemradio",
    "checkbox",
    "link",
  ] as const) {
    const target = page.getByRole(role, { name }).first();
    if ((await target.count()) > 0 && (await target.isVisible())) {
      await target.click({ timeout: 5000 });
      return true;
    }
  }
  return false;
}

async function checkRegionFilter(page: Page, orders: readonly Order[], windows: Window[]) {
  const regions = [...new Set(orders.map((o) => o.region))].sort();
  const settle = async () => {
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(800);
  };
  let tracked = new Set<string>();
  const follow = async (value: (os: Order[]) => number) => {
    const now = await labelledValues(page, "revenue");
    const showing = now.filter(({ shown }) =>
      windows.some((w) => showsValue([shown], value(within(orders, w.start, w.end)))),
    );
    tracked = new Set(
      showing.map(({ path }) => path).filter((p) => tracked.size === 0 || tracked.has(p)),
    );
    return tracked.size > 0;
  };
  if (!(await follow(revenue))) return "no revenue figure shows paid revenue before filtering";
  for (const region of ["EMEA", regions.find((r) => r !== "EMEA") ?? ""].filter((r) =>
    regions.includes(r),
  )) {
    if (!(await choose(page, regions, region)))
      return `no visible control selects region ${region}`;
    await settle();
    if (!(await follow((os) => revenue(os.filter((o) => o.region === region))))) {
      return `after choosing region ${region}, the same revenue figure does not show that region's paid revenue`;
    }
  }
  if (!(await choose(page, regions, ""))) return "no visible control selects all regions";
  await settle();
  if (!(await follow(revenue))) return "choosing all regions does not restore the revenue figure";
  return null;
}

export async function gradePage(
  task: string,
  root: string,
  file: string,
  orders: readonly Order[],
  shots: string | null,
): Promise<PageGrade> {
  const server = await serve(root);
  const browser = await chromium.launch();
  const failures: string[] = [];
  const errors: string[] = [];
  let mobileOverflow = false;
  try {
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktop.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    const url = `${server.url}/${relative(root, file)}`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForTimeout(1000);
    if (shots !== null) await page.screenshot({ path: `${shots}-1440.png`, fullPage: true });
    const windows = gradingWindows(orders);
    const { series, charts } = await seriesOf(page);
    const charted = charts > 0;
    let failure: string | null = null;
    if (task === "setup") {
      failure = charted ? checkWeekly(series, orders) : "no chart is drawn";
    } else if (task === "refund-kpi") {
      const shown = await kpiValues(page, "refund", true);
      const hit = windows.some((w) =>
        showsValue(shown, refundRate(within(orders, w.start, w.end)), true),
      );
      failure = hit
        ? null
        : "the figure labelled refund does not show refunded orders / all orders";
    } else if (task === "channel-bars") {
      failure = checkChannelBars(series, orders, windows);
    } else if (task === "country-table") {
      failure = checkCountryTable(series, orders, windows);
    } else if (task === "region-filter") {
      failure = await checkRegionFilter(page, orders, windows);
    } else if (task === "fix-check") {
      const hit = (shown: Shown[], m: Measure) =>
        windows.some((w) => showsValue(shown, m(within(orders, w.start, w.end))));
      if (!charted) failure = "no chart is drawn";
      else if (!hit(await kpiValues(page, "revenue"), revenue))
        failure = "the figure labelled revenue does not show paid revenue";
      else if (!hit(await kpiValues(page, "orders"), paidOrders))
        failure = "the figure labelled orders does not show paid orders";
    } else {
      failure = `no page check for task ${task}`;
    }
    if (failure !== null) failures.push(failure);
    await desktop.close();
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
    });
    const mobile = await phone.newPage();
    await mobile.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    await mobile.waitForTimeout(1000);
    mobileOverflow = await mobile.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    if (shots !== null) await mobile.screenshot({ path: `${shots}-390.png`, fullPage: true });
    await phone.close();
  } finally {
    await browser.close();
    server.close();
  }
  if (errors.length > 0) failures.unshift(`page error: ${errors[0]}`);
  return { page: relative(root, file), passed: failures.length === 0, failures, mobileOverflow };
}
