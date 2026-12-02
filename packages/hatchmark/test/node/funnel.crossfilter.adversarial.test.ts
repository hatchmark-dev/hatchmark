import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { blockPayload, payloadDashboard, renderDashboardBlocks } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type {
  BlockData,
  DashboardData,
  FunnelData,
  SegmentData,
} from "../../src/compiler/index.js";
import { type CustomRangeData, customRangeDashboard } from "../../src/compiler/period-data.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { blockValidator } from "../render/block-validator.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function lagging(b: FunnelData): FunnelData {
  const { window: _, ...rest } = b;
  return {
    ...rest,
    steps: b.steps.map((s, i) =>
      i === 0
        ? { metric: s.metric, value: null }
        : { metric: s.metric, value: null, fromPrevious: null },
    ),
    overall: null,
    empty: "no_data",
    lagging: b.steps.at(-1)?.metric ?? "",
  };
}
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const CH = ["Paid", "Organic", "Email", "Social"];
const DEV = ["Mobile", "Desktop"];
function events() {
  const r = rng(249);
  const out = ["day,user_id,event,channel,device"];
  for (let d = 0; d < 180; d++) {
    const day = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
    for (let s = 0; s < 8 + Math.floor(r() * 8); s++) {
      const u = `u${Math.floor(r() * 80)}`;
      const ch = CH[Math.floor(r() * (day < "2026-05-15" ? 4 : 3))];
      const dv = DEV[Math.floor(r() * 2)];
      out.push([day, u, "session", ch, dv].join(","));
      if (r() < 0.4) out.push([day, u, "cart", ch, dv].join(","));
      else continue;
      if (r() < 0.5) {
        out.push([day, u, "order", ch, dv].join(","));
        if (r() < 0.6)
          out.push([day, u, "item", ch, dv].join(","), [day, u, "item", ch, dv].join(","));
      }
    }
  }
  return `${out.join("\n")}\n`;
}
const ev = (label: string, e: string, aggregate = "count") =>
  metric({
    label,
    type: "aggregate",
    table: "events",
    time: "day",
    aggregate,
    ...(aggregate === "count_distinct" ? { column: "user_id" } : {}),
    filters: [{ column: "event", op: "eq", value: e }],
  });
const SQL: Record<string, string> = {
  sessions: "count(*) FILTER (WHERE event='session')",
  carts: "count(*) FILTER (WHERE event='cart')",
  orders: "count(*) FILTER (WHERE event='order')",
  items: "count(*) FILTER (WHERE event='item')",
  users: "count(DISTINCT user_id) FILTER (WHERE event='session')",
  buyers: "count(DISTINCT user_id) FILTER (WHERE event='order')",
};
const FUNNELS: Record<string, string[]> = {
  f_counts: ["sessions", "carts", "orders", "items"],
  f_distinct: ["users", "buyers"],
};
let root: string;
let oracle: Oracle;
let csv: string;
let page: SegmentData;
let html: string;
beforeAll(async () => {
  const w = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "XF",
      timezone: "UTC",
      sources: { events: { type: "csv", path: "data/events.csv" } },
    },
    "data/events.csv": events(),
    ...Object.fromEntries(
      Object.entries({
        sessions: ev("Sessions", "session"),
        carts: ev("Carts", "cart"),
        orders: ev("Orders", "order"),
        items: ev("Items", "item"),
        users: ev("Users", "session", "count_distinct"),
        buyers: ev("Buyers", "order", "count_distinct"),
      }).map(([n, m]) => [`metrics/${n}.yaml`, m]),
    ),
    "dashboards/xf.yaml": {
      title: "XF",
      period: { asOf: "2026-06-30", range: "last_90_days", compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_90_days", "all_time"],
          default: "last_90_days",
        },
        { type: "select", id: "device", column: "device", label: "Device" },
      ],
      blocks: [
        { type: "bar", id: "by_channel", metrics: ["orders"], by: "channel" },
        {
          type: "funnel",
          id: "f_counts",
          title: "{{orders}} orders from {{sessions}} sessions",
          steps: FUNNELS.f_counts,
        },
        { type: "funnel", id: "f_distinct", steps: FUNNELS.f_distinct },
      ],
    },
  });
  root = w.root;
  csv = path.join(root, "data/events.csv");
  oracle = await Oracle.open();
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report).slice(0, 2000)).toBe(0);
  html = await readFile(path.join(root, "dist", "xf", "index.html"), "utf8");
  page = readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "{}",
    ),
  );
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});
function views(data: SegmentData, key: string): [string, DashboardData][] {
  const [header = ""] = JSON.parse(key) as string[];
  const pick = data.picks?.[key];
  const base = data.states[header];
  if (!pick || !base) throw new Error(`no pick ${key}`);
  const put = (view: DashboardData, own: BlockData[] = []) => ({
    ...view,
    blocks: view.blocks.map((b) => own.find((o) => o.id === b.id) ?? b),
  });
  const shown = base.data.periodFilter?.selected;
  return [
    ["shown", put(base.data, pick.blocks[""] ?? (shown ? pick.blocks[shown] : undefined))],
    ...Object.entries(base.periods?.presets ?? {}).map(([k, v]): [string, DashboardData] => [
      k,
      put(v, pick.blocks[k]),
    ]),
  ];
}
async function oracleOf(
  steps: string[],
  span: { start: string; end: string } | undefined,
  where: string,
) {
  const win = span
    ? ` AND day >= DATE '${span.start}' AND day < DATE '${span.end}'`
    : " AND day < DATE '2026-06-30'";
  const [row = {}] = await oracle.rows(
    `SELECT ${steps.map((s, i) => `${SQL[s]} AS v${i}`).join(", ")} FROM read_csv('${csv}') WHERE ${where}${win}`,
  );
  const v = steps.map((_, i) => Number(row[`v${i}`]));
  return {
    v,
    r: v.slice(1).map((x, i) => (v[i] === 0 ? null : x / (v[i] as number))),
    o: v[0] === 0 ? null : (v.at(-1) as number) / (v[0] as number),
  };
}
const near = (a: unknown, b: number | null) =>
  b === null
    ? a === null || a === undefined
    : typeof a === "number" && Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b));
it("funnels under every pick, header choice and preset match SQL", async () => {
  const problems: string[] = [];
  let checked = 0;
  for (const key of Object.keys(page.picks ?? {})) {
    const [header = "", id = ""] = JSON.parse(key) as string[];
    const pick = page.picks?.[key];
    const state = page.states[header];
    const value = pick?.select?.[id]?.[0];
    const dev = state?.select?.device ?? [];
    const where = `${(dev.length ? `device IN (${dev.map((d) => `'${d}'`).join(",")}) AND ` : "") + id} = '${String(value)}'`;
    for (const [view, d] of views(page, key)) {
      for (const [fid, steps] of Object.entries(FUNNELS)) {
        const b = d.blocks.find((x) => x.id === fid) as FunnelData;
        const o = await oracleOf(steps, b.window, where);
        const bad: string[] = [];
        b.steps.forEach((s, i) => {
          if (!near(s.value, o.v[i] as number) && !(o.v[i] === 0 && s.value === null))
            bad.push(`v${i}=${s.value}/${o.v[i]}`);
          if (i > 0 && !near(s.fromPrevious, o.r[i - 1] as number | null))
            bad.push(`r${i}=${s.fromPrevious}/${o.r[i - 1]}`);
        });
        if (!near(b.overall, o.o)) bad.push(`overall=${b.overall}/${o.o}`);
        if (fid === "f_counts") {
          const tv = b.titleValues;
          if (
            tv &&
            (!near(tv.orders?.value, o.v[2] as number) ||
              !near(tv.sessions?.value, o.v[0] as number))
          )
            bad.push(`title ${JSON.stringify(tv)} want ${o.v[0]}/${o.v[2]}`);
          if (!tv) bad.push("no titleValues");
        }
        if (bad.length)
          problems.push(
            `${key} ${view} ${fid} window=${JSON.stringify(b.window)}: ${bad.join("; ")}`,
          );
        checked++;
      }
    }
  }
  expect(problems).toEqual([]);
  expect(checked).toBeGreaterThan(20);
});

it("custom range under a pick", async () => {
  const problems: string[] = [];
  let _n = 0;
  for (const [key, pick] of Object.entries(page.picks ?? {})) {
    const [header = "", id = ""] = JSON.parse(key) as string[];
    const state = page.states[header];
    const base = state?.periods?.custom;
    if (!base || !pick.custom) {
      problems.push(`${key}: no custom`);
      continue;
    }
    const value = pick.select?.[id]?.[0];
    const dev = state?.select?.device ?? [];
    const where = `${(dev.length ? `device IN (${dev.map((d) => `'${d}'`).join(",")}) AND ` : "") + id} = '${String(value)}'`;
    for (const range of [
      { start: "2026-02-10", end: "2026-04-20" },
      { start: "2026-05-20", end: "2026-06-30" },
    ]) {
      const d = customRangeDashboard(
        { ...base, ...pick.custom } as CustomRangeData,
        "period",
        range,
      );
      const b = d.blocks.find((x) => x.id === "f_counts") as FunnelData;
      const o = await oracleOf(FUNNELS.f_counts as string[], b.window ?? range, where);
      b.steps.forEach((s, i) => {
        if (!near(s.value, o.v[i] as number) && !(o.v[i] === 0 && s.value === null))
          problems.push(`${key + JSON.stringify(range)} v${i}=${s.value}/${o.v[i]}`);
        if (i > 0 && !near(s.fromPrevious, o.r[i - 1] as number | null))
          problems.push(`${key} r${i}=${s.fromPrevious}/${o.r[i - 1]}`);
      });
      if (!near(b.overall, o.o)) problems.push(`${key} overall ${b.overall}/${o.o}`);
      const dist = d.blocks.find((x) => x.id === "f_distinct") as FunnelData;
      if (!dist.withheld)
        problems.push(`${key} distinct not withheld ${JSON.stringify(dist.steps)}`);
      const tv = b.titleValues;
      if (tv && !near(tv.orders?.value, o.v[2] as number))
        problems.push(`${key} title ${JSON.stringify(tv)} want ${o.v[2]}`);
      _n++;
    }
  }
  expect(problems).toEqual([]);
});

it("funnel payloads under a pick, a custom range and a lagging window", async () => {
  const validate = blockValidator();
  const look = { palette: "bluebell" } as const;
  const problems: string[] = [];
  let _n = 0;
  const dashboards: [string, DashboardData][] = [];
  for (const [key, pick] of Object.entries(page.picks ?? {})) {
    const [header = ""] = JSON.parse(key) as string[];
    const base = page.states[header]?.periods?.custom;
    for (const [view, d] of views(page, key)) dashboards.push([`${key} ${view}`, d]);
    if (base && pick.custom)
      dashboards.push([
        `${key} custom`,
        customRangeDashboard({ ...base, ...pick.custom } as CustomRangeData, "period", {
          start: "2026-02-10",
          end: "2026-04-20",
        }),
      ]);
  }
  const first = dashboards[0]?.[1];
  if (first === undefined) throw new Error("no dashboards");
  dashboards.push([
    "synthetic lagging",
    {
      ...first,
      blocks: first.blocks.map((b) => (b.type === "funnel" ? lagging(b) : b)),
    },
  ]);
  for (const [tag, d] of dashboards) {
    for (const id of ["f_counts", "f_distinct"]) {
      const p = blockPayload(d, id, look);
      if (!p) {
        problems.push(`${tag} ${id} no payload`);
        continue;
      }
      if (!validate(p))
        problems.push(`${tag} ${id} invalid ${JSON.stringify(validate.errors).slice(0, 300)}`);
      if (JSON.stringify(p.block) !== JSON.stringify(d.blocks.find((b) => b.id === id)))
        problems.push(`${tag} ${id} block differs`);
      const want =
        renderDashboardBlocks(d).match(
          new RegExp(
            `<section class="hm-card hm-funnel-card"[^>]*aria-labelledby="hm-${id}-t".*?</section>`,
            "s",
          ),
        )?.[0] ?? "";
      const got =
        renderDashboardBlocks(payloadDashboard(p)).match(
          /<section class="hm-card hm-funnel-card".*?<\/section>/s,
        )?.[0] ?? "";
      if (want !== got) problems.push(`${tag} ${id} card differs`);
      const h = want.match(/<h2[^>]*>(.*?)<\/h2>(?:<p>(.*?)<\/p>)?/s);
      const dec = (s: string | undefined) =>
        (s ?? "")
          .replaceAll("&amp;", "&")
          .replaceAll("&quot;", '"')
          .replaceAll("&#39;", "'")
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">");
      if (dec(h?.[1]) !== p.heading.title || dec(h?.[2]) !== p.heading.subtitle)
        problems.push(
          `${tag} ${id} heading ${JSON.stringify(p.heading)} vs ${JSON.stringify([h?.[1], h?.[2]])}`,
        );
      _n++;
    }
  }
  expect(problems).toEqual([]);
});
