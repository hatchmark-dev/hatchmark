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
}

interface Window {
  start: string;
  end: string;
}

interface ChartData {
  type: string;
  labels: string[];
  values: number[];
}

const UNITS: Record<string, number> = { K: 1e3, k: 1e3, M: 1e6, B: 1e9 };

export function shownNumbers(text: string): Shown[] {
  const found: Shown[] = [];
  for (const m of text.matchAll(/(-?)\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s?([KkMB%])?/g)) {
    const [, sign = "", whole = "", fraction = "", suffix = ""] = m;
    const unit = UNITS[suffix] ?? 1;
    const digits = Number(`${whole.replaceAll(",", "")}.${fraction || "0"}`);
    found.push({
      value: (sign === "-" ? -digits : digits) * unit,
      tolerance: 0.5 * 10 ** -fraction.length * unit + 1e-9,
      percent: suffix === "%",
    });
  }
  return found;
}

export function showsValue(shown: readonly Shown[], value: number, percent = false): boolean {
  const target = percent ? value * 100 : value;
  return shown.some((s) => s.percent === percent && Math.abs(s.value - target) <= s.tolerance);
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

async function chartsOf(page: Page): Promise<ChartData[]> {
  return page.evaluate(() => {
    const out: { type: string; labels: string[]; values: number[] }[] = [];
    const w = window as unknown as Record<string, any>;
    const num = (v: unknown) =>
      typeof v === "number" ? v : Number((v as { y?: unknown; x?: unknown })?.y ?? v);
    try {
      for (const c of Object.values(w.Chart?.instances ?? {}) as any[]) {
        const horizontal = c.options?.indexAxis === "y";
        for (const d of c.data?.datasets ?? []) {
          out.push({
            type: String(d.type ?? c.config?.type ?? c.type ?? ""),
            labels: (c.data.labels ?? []).map(String),
            values: (d.data ?? []).map((v: any) =>
              horizontal && typeof v === "object" ? Number(v.x) : num(v),
            ),
          });
        }
      }
    } catch {}
    try {
      for (const el of document.querySelectorAll("[_echarts_instance_]")) {
        const option = w.echarts.getInstanceByDom(el).getOption();
        const axis = [...(option.xAxis ?? []), ...(option.yAxis ?? [])].find(
          (a: any) => a.type === "category",
        );
        for (const s of option.series ?? []) {
          out.push({
            type: String(s.type),
            labels: (axis?.data ?? []).map(String),
            values: (s.data ?? []).map(num),
          });
        }
      }
    } catch {}
    try {
      for (const el of document.querySelectorAll(".js-plotly-plot") as any) {
        for (const t of el.data ?? []) {
          const horizontal = t.orientation === "h";
          out.push({
            type: String(t.type ?? ""),
            labels: (horizontal ? t.y : (t.x ?? [])).map(String),
            values: (horizontal ? t.x : (t.y ?? [])).map(Number),
          });
        }
      }
    } catch {}
    return out;
  });
}

async function textsWith(page: Page, pattern: string): Promise<string[]> {
  return page.evaluate((source) => {
    const re = new RegExp(source, "i");
    return [...document.querySelectorAll<HTMLElement>("body *")]
      .filter((el) => el.offsetParent !== null || el.tagName === "svg")
      .map((el) => el.innerText ?? el.textContent ?? "")
      .filter((t) => t.length < 400 && re.test(t));
  }, pattern);
}

function descending(values: Map<string, number>): string[] {
  return [...values].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

async function checkChannelBars(page: Page, orders: readonly Order[], windows: Window[]) {
  const channels = [...new Set(orders.map((o) => o.channel))];
  const charts = await chartsOf(page);
  for (const w of windows) {
    const totals = byColumn(within(orders, w.start, w.end), "channel", revenue);
    const order = descending(totals);
    for (const c of charts) {
      if (!/bar/i.test(c.type) || c.labels.length !== channels.length) continue;
      if (c.labels.join("\n") !== order.join("\n")) continue;
      if (
        c.labels.every(
          (l, i) => Math.abs((c.values[i] ?? Number.NaN) - (totals.get(l) ?? 0)) <= 0.5,
        )
      )
        return null;
    }
    const blocks = await page.evaluate((names) => {
      return [...document.querySelectorAll<HTMLElement>("body *")]
        .map((el) => el.innerText ?? "")
        .filter((t) => names.every((n) => t.includes(n)))
        .sort((a, b) => a.length - b.length)
        .slice(0, 3);
    }, channels);
    for (const text of blocks) {
      const seen = order.map((n) => text.indexOf(n));
      if (!seen.every((p, i) => i === 0 || p > (seen[i - 1] ?? 0))) continue;
      const numbersFollow = order.every((n, i) => {
        const after = text.slice((seen[i] ?? 0) + n.length, seen[i + 1] ?? undefined);
        return showsValue(shownNumbers(after), totals.get(n) ?? 0);
      });
      if (numbersFollow) return null;
    }
  }
  return "no bar chart showing every channel's paid revenue, largest first";
}

async function checkCountryTable(page: Page, orders: readonly Order[], windows: Window[]) {
  const countries = [...new Set(orders.map((o) => o.country))].sort((a, b) => b.length - a.length);
  const tables = await page.evaluate(() => {
    const groups = new Map<Element, string[]>();
    for (const row of document.querySelectorAll<HTMLElement>("tr, [role=row]")) {
      const table =
        row.closest("table, [role=table], [role=grid]") ?? row.parentElement ?? document.body;
      groups.set(table, [...(groups.get(table) ?? []), row.innerText]);
    }
    return [...groups.values()];
  });
  for (const w of windows) {
    const scoped = within(orders, w.start, w.end);
    const top = descending(byColumn(scoped, "country", revenue)).slice(0, 10);
    const measures: Measure[] = [revenue, paidOrders, payingCustomers];
    const expected = measures.map((m) => byColumn(scoped, "country", m));
    for (const rows of tables) {
      const named = rows
        .map((text) => ({ text, country: countries.find((c) => text.includes(c)) }))
        .filter((r): r is { text: string; country: string } => r.country !== undefined);
      if (named.length !== 10 || named.map((r) => r.country).join("\n") !== top.join("\n"))
        continue;
      const ok = named.every((r) => {
        const shown = shownNumbers(r.text.replace(r.country, ""));
        return expected.every((e) => showsValue(shown, e.get(r.country) ?? Number.NaN));
      });
      if (ok) return null;
    }
  }
  return "no table of the 10 countries with the most paid revenue, with revenue, paid orders and paying customers";
}

async function checkRegionFilter(page: Page, orders: readonly Order[], windows: Window[]) {
  const regions = [...new Set(orders.map((o) => o.region))];
  const pick = regions.includes("EMEA") ? "EMEA" : (regions[0] ?? "");
  const before = await page.evaluate(() => document.body.innerText);
  const selected = await page.evaluate(
    ({ names, choice }) => {
      for (const select of document.querySelectorAll("select")) {
        const labels = [...select.options].map((o) => o.text.trim());
        if (!names.every((n) => labels.includes(n))) continue;
        const option = [...select.options].find((o) => o.text.trim() === choice);
        if (option === undefined) continue;
        select.value = option.value;
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
      return false;
    },
    { names: regions, choice: pick },
  );
  if (!selected) {
    const target = page.getByText(pick, { exact: true }).first();
    if ((await target.count()) === 0) return `no control on the page selects region ${pick}`;
    await target.click({ timeout: 5000 }).catch(() => {});
  }
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => document.body.innerText);
  if (after === before) return `choosing region ${pick} does not change the page`;
  const shown = shownNumbers(after);
  const hit = windows.some((w) =>
    showsValue(shown, revenue(within(orders, w.start, w.end).filter((o) => o.region === pick))),
  );
  return hit
    ? null
    : `after choosing region ${pick}, the page does not show that region's paid revenue`;
}

function checkWeekly(orders: readonly Order[], source: string) {
  const shown = shownNumbers(source).filter((s) => !s.percent);
  for (const start of [1, 0] as const) {
    let run = 0;
    for (const value of weeklyRevenue(orders, start).values()) {
      run = showsValue(shown, value) ? run + 1 : 0;
      if (run >= 8) return null;
    }
  }
  return "the page does not hold 8 consecutive weekly paid-revenue totals";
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
    const responses: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("response", async (r) => {
      if (/json|javascript|csv|text/.test(r.headers()["content-type"] ?? "")) {
        responses.push(await r.text().catch(() => ""));
      }
    });
    const url = `${server.url}/${relative(root, file)}`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForTimeout(1000);
    const chartDrawn = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("svg, canvas")].some((el) => {
        const box = el.getBoundingClientRect();
        if (box.width < 200 || box.height < 100) return false;
        if (el instanceof HTMLCanvasElement) {
          try {
            const data = el.getContext("2d")?.getImageData(0, 0, el.width, el.height).data ?? [];
            for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) return true;
            return false;
          } catch {
            return true;
          }
        }
        return el.querySelectorAll("path, rect, polyline, line").length > 3;
      }),
    );
    if (shots !== null) await page.screenshot({ path: `${shots}-1440.png`, fullPage: true });
    const windows = gradingWindows(orders);
    let failure: string | null = null;
    if (task === "setup") {
      if (!chartDrawn) failure = "no chart is drawn";
      else failure = checkWeekly(orders, [await page.content(), ...responses].join("\n"));
    } else if (task === "refund-kpi") {
      const shown = (await textsWith(page, "refund")).flatMap(shownNumbers);
      const hit = windows.some((w) =>
        showsValue(shown, refundRate(within(orders, w.start, w.end)), true),
      );
      failure = hit ? null : "no figure labelled refund showing refunded orders / all orders";
    } else if (task === "channel-bars") {
      failure = await checkChannelBars(page, orders, windows);
    } else if (task === "country-table") {
      failure = await checkCountryTable(page, orders, windows);
    } else if (task === "region-filter") {
      failure = await checkRegionFilter(page, orders, windows);
    } else if (task === "fix-check") {
      const shown = shownNumbers(await page.evaluate(() => document.body.innerText));
      const hit = (m: Measure) =>
        windows.some((w) => showsValue(shown, m(within(orders, w.start, w.end))));
      if (!hit(revenue)) failure = "the page does not show paid revenue";
      else if (!hit(paidOrders)) failure = "the page does not show paid orders";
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
