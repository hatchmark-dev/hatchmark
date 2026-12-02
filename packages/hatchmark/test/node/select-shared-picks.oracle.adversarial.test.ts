import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { crossKey, type KpiData, type SegmentData, stateKey } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 300_000 });
afterAll(removeProjects);

const runs = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/compiler/run.js", async (orig) => {
  const m = await orig<typeof import("../../src/compiler/run.js")>();
  return {
    ...m,
    runDashboardBindings: (...a: Parameters<typeof m.runDashboardBindings>) => {
      runs.count += a[3].length;
      return m.runDashboardBindings(...a);
    },
  };
});

const CLUBS = ["EU", "NATO", "EEA"];
const PERIOD_FILTER = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", "last_12_months"],
  default: "last_12_months",
  custom: false,
};
const PERIOD = { asOf: "2026-06-30", range: "last_12_months", compare: "previous_period" };

type Row = { club: string; member: string };
type Stat = { country: string; amount: number; day: number };
type Roster = { club: string; country: string };

function dataset(countries: number) {
  const names = Array.from(
    { length: countries },
    (_, i) => `Country ${String(i + 1).padStart(2, "0")}`,
  );
  const members: Row[] = names.flatMap((member, i) =>
    CLUBS.filter((_, c) => (i + c) % (c + 2) !== 0).map((club) => ({ club, member })),
  );
  const stats: Stat[] = names.flatMap((country, i) =>
    Array.from({ length: 1 + (i % 3) }, (_, k) => ({
      country,
      amount: 7 * i + 3 * k + 1,
      day: 1 + ((i + k) % 27),
    })),
  );
  const roster: Roster[] = names.flatMap((country, i) =>
    CLUBS.filter((_, c) => (i * (c + 1)) % 3 !== 1).map((club) => ({ club, country })),
  );
  return { names, members, stats, roster };
}

async function build(countries: number, extra: unknown[], filters: unknown[] = []) {
  const { names, members, stats, roster } = dataset(countries);
  const day = (d: number) => `2026-05-${String(d).padStart(2, "0")}T10:00:00Z`;
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "shared",
      timezone: "UTC",
      sources: {
        members: { type: "csv", path: "data/members.csv" },
        stats: { type: "csv", path: "data/stats.csv" },
        roster: { type: "csv", path: "data/roster.csv" },
      },
    },
    "data/members.csv": `ordered_at,club,member\n${members.map((r) => `${day(2)},${r.club},${r.member}`).join("\n")}\n`,
    "data/stats.csv": `ordered_at,country,amount\n${stats.map((s) => `${day(s.day)},${s.country},${s.amount}`).join("\n")}\n`,
    "data/roster.csv": `ordered_at,club,country\n${roster.map((r) => `${day(3)},${r.club},${r.country}`).join("\n")}\n`,
    "metrics/members.yaml": metric({
      type: "aggregate",
      table: "members",
      time: "ordered_at",
      aggregate: "count",
    }),
    "metrics/amount.yaml": metric({
      type: "aggregate",
      table: "stats",
      time: "ordered_at",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/roster.yaml": metric({
      type: "aggregate",
      table: "roster",
      time: "ordered_at",
      aggregate: "count",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: PERIOD,
      filters: [{ type: "select", id: "club", column: "club" }, ...filters],
      blocks: [
        { type: "kpi", id: "k_members", metric: "members" },
        { type: "bar", id: "by_country", metrics: ["amount"], by: "country" },
        { type: "kpi", id: "k_amount", metric: "amount" },
        ...extra,
      ],
    },
  });
  const built = await buildProject(root, ["--no-cache"]);
  const html = await readFile(path.join(root, "dist/d/index.html"), "utf8").catch(() => "");
  const raw = JSON.parse(
    html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
      "null",
  );
  const data = readSegments(raw) as SegmentData | null;
  return { built, raw, data, names, members, stats, roster };
}

const kpi = (data: SegmentData, header: string, id: string, pick?: [string, string]) => {
  const own = pick ? data.picks?.[crossKey(header, pick[0], pick[1])]?.blocks[""] : undefined;
  return (own?.find((b) => b.id === id) ??
    data.states[header]?.data.blocks.find((b) => b.id === id)) as KpiData | undefined;
};

function oracle(
  set: ReturnType<typeof dataset>,
  club: string | undefined,
  country: string | undefined,
) {
  return {
    members: set.members.filter((r) => club === undefined || r.club === club).length,
    amount: set.stats
      .filter((s) => country === undefined || s.country === country)
      .reduce((n, s) => n + s.amount, 0),
    roster: set.roster.filter(
      (r) =>
        (club === undefined || r.club === club) && (country === undefined || r.country === country),
    ).length,
  };
}

function check(result: Awaited<ReturnType<typeof build>>, ids: string[]) {
  const data = result.data as SegmentData;
  const column = data.crossfilter?.find((c) => c.blocks.includes("by_country"));
  expect(column, "country pick offered").toBeDefined();
  const problems: string[] = [];
  let checked = 0;
  for (const club of [undefined, ...CLUBS]) {
    const header = stateKey([club === undefined ? [] : [club]], "");
    expect(data.states[header], header).toBeDefined();
    for (const country of [undefined, ...result.names]) {
      const pick =
        country === undefined ? undefined : ([column?.id ?? "", country] as [string, string]);
      if (pick && data.picks?.[crossKey(header, pick[0], pick[1])] === undefined) {
        problems.push(`no pick ${header} ${country}`);
        continue;
      }
      const want = oracle(result, club, country);
      for (const id of ids) {
        const got = kpi(data, header, id, pick)?.value;
        const expected =
          id === "k_members" ? want.members : id === "k_roster" ? want.roster : want.amount;
        if ((got ?? 0) !== expected)
          problems.push(`${id} club=${club} country=${country}: ${got} != ${expected}`);
        checked++;
      }
      const state = pick ? data.picks?.[crossKey(header, pick[0], pick[1])] : undefined;
      if (
        state &&
        JSON.stringify(state.select) !==
          JSON.stringify({ club: club === undefined ? [] : [club], [pick?.[0] ?? ""]: [country] })
      )
        problems.push(`select of ${header} ${country}: ${JSON.stringify(state.select)}`);
    }
  }
  expect(problems).toEqual([]);
  return checked;
}

const likes = (raw: { picks?: Record<string, unknown> }) =>
  Object.values(raw.picks ?? {}).filter((p) => typeof p === "object" && p !== null && "like" in p)
    .length;

const count = (table: string) =>
  metric({ type: "aggregate", table, time: "day", aggregate: "count" });

async function twoColumns({ countryCount = 62, regionCount = 62, market = false } = {}) {
  const days = ["2026-05-20T10:00:00Z", "2026-06-22T10:00:00Z"];
  const countries = Array.from(
    { length: countryCount },
    (_, i) => `C${String(i).padStart(2, "0")}`,
  );
  const regions = Array.from({ length: regionCount }, (_, i) => `R${String(i).padStart(2, "0")}`);
  const markets = {
    sources: {
      markets: { type: "csv", path: "data/markets.csv" },
      market_stats: { type: "csv", path: "data/market_stats.csv" },
    },
    files: {
      "data/markets.csv": `day,market\n${days[1]},a\n${days[1]},b\n`,
      "data/market_stats.csv": `day,market,label,lane,amount\n${days[1]},a,${"x".repeat(400_000)},first,1\n${days[1]},b,short,last,100\n`,
      "metrics/markets.yaml": count("markets"),
      "metrics/market_amount.yaml": metric({
        type: "aggregate",
        table: "market_stats",
        time: "day",
        aggregate: "sum",
        column: "amount",
      }),
    },
    blocks: [
      { type: "bar", id: "markets", by: "market", metrics: ["markets"] },
      {
        type: "table",
        id: "market_table",
        by: ["label", "lane"],
        metrics: ["market_amount"],
        limit: 1,
        sort: { by: "market_amount", order: "desc" },
      },
    ],
  };
  const rows = (keys: string[], column: string) =>
    `day,club,${column}\n${days.flatMap((d) => keys.map((k, i) => `${d},${i ? "B" : "A"},${k}`)).join("\n")}\n`;
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "cap",
      timezone: "UTC",
      sources: {
        countries: { type: "csv", path: "data/countries.csv" },
        regions: { type: "csv", path: "data/regions.csv" },
        stats: { type: "csv", path: "data/stats.csv" },
        ...(market ? markets.sources : {}),
      },
    },
    ...(market ? markets.files : {}),
    "data/countries.csv": rows(countries, "country"),
    "data/regions.csv": rows(regions, "region"),
    "data/stats.csv": `day,country,region,amount\n${days
      .flatMap((d, j) =>
        countries.map((k, i) => `${d},${k},${regions[(i * 13 + 3) % regions.length]},${i + 1 + j}`),
      )
      .join("\n")}\n`,
    "metrics/countries.yaml": count("countries"),
    "metrics/regions.yaml": count("regions"),
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "stats",
      time: "day",
      aggregate: "sum",
      column: "amount",
    }),
    "segments/positive.yaml": {
      label: "Positive",
      filters: [{ column: "amount", op: "gte", value: 0 }],
    },
    "dashboards/d.yaml": {
      title: "Cap",
      period: { asOf: "2026-06-30", range: "last_90_days", compare: "none" },
      filters: [
        { type: "select", id: "club", column: "club" },
        { type: "segment", id: "segment", segments: ["positive"] },
      ],
      blocks: [
        { type: "bar", id: "country_list", by: "country", metrics: ["countries"], limit: 64 },
        { type: "bar", id: "region_list", by: "region", metrics: ["regions"], limit: 64 },
        { type: "kpi", id: "revenue", metric: "revenue" },
        ...(market ? markets.blocks : []),
      ],
    },
  });
  return buildProject(root, ["--no-cache"]);
}

async function revealedPicks() {
  const day = "2026-06-29T10:00:00Z";
  const countries = Array.from({ length: 30 }, (_, i) => `C${String(i).padStart(2, "0")}`);
  const clubs = Array.from({ length: 40 }, (_, i) => `Club${String(i).padStart(2, "0")}`);
  const sum = (table: string, column: string) =>
    metric({ type: "aggregate", table, time: "day", aggregate: "sum", column });
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "reveal",
      timezone: "UTC",
      sources: {
        listing: { type: "csv", path: "data/listing.csv" },
        receipts: { type: "csv", path: "data/receipts.csv" },
      },
    },
    "data/listing.csv": `day,club,country,score\n${clubs
      .flatMap((club, i) =>
        countries.map((country, j) => `${day},${club},${country},${i % 30 === j ? 1000 : 1}`),
      )
      .join("\n")}\n`,
    "data/receipts.csv": `day,country,amount\n${countries.map((c, j) => `${day},${c},${j + 1}`).join("\n")}\n`,
    "metrics/score.yaml": sum("listing", "score"),
    "metrics/amount.yaml": sum("receipts", "amount"),
    "dashboards/d.yaml": {
      title: "Reveal",
      description: "x".repeat(58_454),
      period: { asOf: "2026-06-30", range: "last_90_days", compare: "none" },
      filters: [{ type: "select", id: "club", column: "club" }],
      blocks: [
        { type: "bar", id: "top", metrics: ["score"], by: "country", limit: 1 },
        { type: "kpi", id: "amount", metric: "amount" },
      ],
    },
  });
  runs.count = 0;
  const built = await buildProject(root, ["--no-cache"]);
  return { built, runs: runs.count };
}

async function oneCountryPerClub({ aisle = false } = {}) {
  const clubs = Array.from({ length: 35 }, (_, i) => `Club ${String(i + 1).padStart(2, "0")}`);
  const countries = clubs.map((_, i) => `Land ${String(i + 1).padStart(2, "0")}`);
  const roster = clubs.flatMap((club, i) =>
    Array.from({ length: i === 0 ? 2 : 1 }, () => `2026-05-02T10:00:00Z,${club},${countries[i]}`),
  );
  const stats = countries.flatMap((country, i) => [
    `2026-05-03T10:00:00Z,${country},${i + 1},north`,
    `2026-05-03T10:00:00Z,${country},${2 * i + 3},south`,
  ]);
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "cap",
      timezone: "UTC",
      sources: {
        roster: { type: "csv", path: "data/roster.csv" },
        stats: { type: "csv", path: "data/stats.csv" },
        ...(aisle
          ? {
              aisle: { type: "csv", path: "data/aisle.csv" },
              labels: { type: "csv", path: "data/labels.csv" },
            }
          : {}),
      },
    },
    ...(aisle
      ? {
          "data/aisle.csv": "ordered_at,aisle\n2026-05-02T10:00:00Z,a\n",
          "data/labels.csv": `ordered_at,aisle,label,lane,amount\n2026-05-02T10:00:00Z,a,${"x".repeat(60_000)},first,1\n2026-05-02T10:00:00Z,,short,last,100\n`,
          "metrics/aisles.yaml": metric({
            type: "aggregate",
            table: "aisle",
            time: "ordered_at",
            aggregate: "count",
          }),
          "metrics/label_amount.yaml": metric({
            type: "aggregate",
            table: "labels",
            time: "ordered_at",
            aggregate: "sum",
            column: "amount",
          }),
        }
      : {}),
    "data/roster.csv": `ordered_at,club,country\n${roster.join("\n")}\n`,
    "data/stats.csv": `ordered_at,country,amount,region\n${stats.join("\n")}\n`,
    "metrics/rows.yaml": metric({
      type: "aggregate",
      table: "roster",
      time: "ordered_at",
      aggregate: "count",
    }),
    "metrics/amount.yaml": metric({
      type: "aggregate",
      table: "stats",
      time: "ordered_at",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-06-30", range: "last_12_months", compare: "previous_period" },
      filters: [
        { type: "select", id: "club", column: "club" },
        { type: "select", id: "region", column: "region" },
      ],
      blocks: [
        {
          type: "bar",
          id: "top_country",
          metrics: ["rows"],
          by: "country",
          sort: { by: "rows", order: "desc" },
          limit: 1,
        },
        { type: "kpi", id: "k_amount", metric: "amount" },
        ...(aisle
          ? [
              { type: "bar", id: "by_aisle", metrics: ["aisles"], by: "aisle" },
              {
                type: "table",
                id: "labels",
                by: ["label", "lane"],
                metrics: ["label_amount"],
                limit: 1,
                sort: { by: "label_amount", order: "desc" },
              },
            ]
          : []),
      ],
    },
  });
  const built = await buildProject(root, ["--no-cache"]);
  const html = await readFile(path.join(root, "dist/d/index.html"), "utf8");
  const raw = html.match(/data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ?? "{}";
  return { built, data: readSegments(JSON.parse(raw)) as SegmentData };
}

async function disjointReveals() {
  const day = "2026-06-29T10:00:00Z";
  const clubs = Array.from({ length: 64 }, (_, i) => `Club ${String(i).padStart(2, "0")}`);
  const rows = clubs.flatMap((club, i) => {
    const n = String(i).padStart(2, "0");
    return [
      `${day},${club},top,V${n},100`,
      `${day},${club},Y${n},primary,90`,
      `${day},${club},Z${n},primary,80`,
    ];
  });
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "reveals",
      timezone: "UTC",
      sources: { facts: { type: "csv", path: "data/facts.csv" } },
    },
    "data/facts.csv": `day,club,country,flag,amount\n${rows.join("\n")}\n`,
    "metrics/amount.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "day",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/d.yaml": {
      title: "Reveals",
      period: { asOf: "2026-06-30", range: "last_90_days", compare: "none" },
      filters: [{ type: "select", id: "club", column: "club", options: clubs }],
      blocks: [
        { type: "bar", id: "by_country", metrics: ["amount"], by: "country", limit: 1 },
        { type: "bar", id: "by_flag", metrics: ["amount"], by: "flag", limit: 1 },
        { type: "kpi", id: "amount", metric: "amount" },
      ],
    },
  });
  return buildProject(root, ["--no-cache"]);
}

describe("picks shared across choices of a select that can't reach them", () => {
  it("names every revealed pick it cuts at the 256 a page builds", async () => {
    const built = await disjointReveals();
    expect(built.code, JSON.stringify(built.report).slice(0, 1500)).toBe(0);
    const left = (built.report as { diagnostics: { code: string; message: string }[] }).diagnostics
      .filter((d) => d.code === "HM4027")
      .map((d) => d.message);
    expect(left.sort()).toEqual([
      'dashboard "d" leaves out 32 picks of "country" in "by_country", past the 256 a page builds',
      'dashboard "d" leaves out 32 picks of "flag" in "by_flag", past the 256 a page builds',
    ]);
  });

  it("builds each choice on its own when sharing would need more runs", async () => {
    const { built, data } = await oneCountryPerClub();
    expect(built.code, JSON.stringify(built.report).slice(0, 1500)).toBe(0);
    const left = (built.report as { diagnostics: { code: string; message: string }[] }).diagnostics
      .filter((d) => d.code === "HM4027")
      .map((d) => d.message);
    expect(left).toEqual([
      'dashboard "d" leaves out 62 picks of "country" in "top_country", past the 256 a page builds',
    ]);
    expect(Object.keys(data.states)).toHaveLength(108);
    expect(Object.keys(data.picks ?? {})).toHaveLength(148);
  });

  it("doesn't count a probe it refuses for size against the 256 a page builds", async () => {
    const { built, data } = await oneCountryPerClub({ aisle: true });
    expect(built.code, JSON.stringify(built.report).slice(0, 1500)).toBe(0);
    const left = (built.report as { diagnostics: { code: string; message: string }[] }).diagnostics
      .filter((d) => d.code === "HM4027")
      .map((d) => d.message);
    expect(left).toHaveLength(2);
    expect(left.find((m) => m.includes('"aisle"'))).toContain("MB the page has left for picks");
    expect(left.find((m) => m.includes('"country"'))).toContain("past the 256 a page builds");
    expect(Object.keys(data.states)).toHaveLength(108);
    expect(Object.keys(data.picks ?? {})).toHaveLength(148);
  });

  it("counts picks revealed by other picks towards the 256 a page builds, even when they don't fit", async () => {
    const { built, runs } = await revealedPicks();
    expect(built.code, JSON.stringify(built.report).slice(0, 1500)).toBe(0);
    expect(runs).toBeGreaterThan(41);
    expect(runs).toBeLessThanOrEqual(256);
    const left = (built.report as { diagnostics: { code: string; message: string }[] }).diagnostics
      .filter((d) => d.code === "HM4027")
      .map((d) => d.message);
    expect(left.join("\n")).toContain("past the 256 a page builds");
  });

  it("counts every pick it runs towards the 256 a page builds", async () => {
    const built = await twoColumns();
    expect(built.code, JSON.stringify(built.report).slice(0, 1500)).toBe(0);
    const left = (built.report as { diagnostics: { code: string; message: string }[] }).diagnostics
      .filter((d) => d.code === "HM4027")
      .map((d) => d.message);
    expect(left).toHaveLength(1);
    expect(left[0]).toContain("past the 256");
  });

  it("counts the runs of a pick it leaves out for size towards the 256 a page builds", async () => {
    const built = await twoColumns({ countryCount: 60, regionCount: 61, market: true });
    expect(built.code, JSON.stringify(built.report).slice(0, 1500)).toBe(0);
    const left = (built.report as { diagnostics: { code: string; message: string }[] }).diagnostics
      .filter((d) => d.code === "HM4027")
      .map((d) => d.message);
    expect(left).toHaveLength(2);
    expect(left.find((m) => m.includes('"market"'))).toContain("MB the page has left for picks");
    expect(left.find((m) => m.includes('"region"'))).toContain("past the 256");
    expect(left.join("\n")).not.toContain('"country"');
  });

  it("shows every club × country exactly, building each country once", async () => {
    const result = await build(12, []);
    expect(result.built.code, JSON.stringify(result.built.report).slice(0, 1500)).toBe(0);
    expect(check(result, ["k_members", "k_amount"])).toBeGreaterThan(100);
    expect(likes(result.raw)).toBeGreaterThan(0);
  });

  it("builds per choice when a picked block also reads the select", async () => {
    const result = await build(12, [{ type: "kpi", id: "k_roster", metric: "roster" }]);
    expect(result.built.code, JSON.stringify(result.built.report).slice(0, 1500)).toBe(0);
    check(result, ["k_members", "k_amount", "k_roster"]);
  });

  it("shows every preset of every club × country exactly", async () => {
    const result = await build(8, [], [PERIOD_FILTER]);
    expect(result.built.code, JSON.stringify(result.built.report).slice(0, 1500)).toBe(0);
    const data = result.data as SegmentData;
    const column = data.crossfilter?.find((c) => c.blocks.includes("by_country"))?.id ?? "";
    const problems: string[] = [];
    for (const club of [undefined, ...CLUBS]) {
      const header = stateKey([club === undefined ? [] : [club]], "");
      const state = data.states[header];
      for (const preset of PERIOD_FILTER.options) {
        const inside = preset !== "last_30_days";
        for (const country of [undefined, ...result.names]) {
          const pick =
            country === undefined ? undefined : data.picks?.[crossKey(header, column, country)];
          if (country !== undefined && pick === undefined) {
            problems.push(`no pick ${header} ${country}`);
            continue;
          }
          const shown = (id: string) =>
            ((pick?.blocks[preset] ?? []).find((b) => b.id === id) ??
              state?.periods?.presets[preset]?.blocks.find((b) => b.id === id)) as
              | KpiData
              | undefined;
          const want = oracle(result, club, country);
          const members = inside ? want.members : 0;
          const amount = inside ? want.amount : 0;
          if ((shown("k_members")?.value ?? 0) !== members)
            problems.push(`members ${preset} ${club} ${country}: ${shown("k_members")?.value}`);
          if ((shown("k_amount")?.value ?? 0) !== amount)
            problems.push(`amount ${preset} ${club} ${country}: ${shown("k_amount")?.value}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("fits 64 countries under four choices, where per-choice picks pass the 256 cap", async () => {
    const shared = await build(64, []);
    expect(shared.built.code).toBe(0);
    const codes = (shared.built.report as { diagnostics: { code: string }[] }).diagnostics.map(
      (d) => d.code,
    );
    expect(codes).not.toContain("HM4027");
    check(shared, ["k_members", "k_amount"]);
    const dependent = await build(64, [{ type: "kpi", id: "k_roster", metric: "roster" }]);
    const left = (
      dependent.built.report as { diagnostics: { code: string; message: string }[] }
    ).diagnostics.filter((d) => d.code === "HM4027");
    expect(left.map((d) => d.message).join("\n")).toContain("past the 256");
  });
});
