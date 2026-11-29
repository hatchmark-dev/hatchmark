import { afterAll, describe, expect, it } from "vitest";
import type { ScatterData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const csvCell = (v: string | null) =>
  v === null ? "" : /[",]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;

const project = (name: string, lines: string[], limit?: number) =>
  writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name,
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": `${lines.join("\n")}\n`,
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      time: "ordered_at",
      label: "Revenue",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "orders",
      time: "ordered_at",
      label: "Orders",
      aggregate: "count",
      column: "amount",
    }),
    "dashboards/f.yaml": {
      title: "F",
      period: { asOf: "2026-06-28", range: "year_to_date", compare: "none" },
      blocks: [
        {
          type: "scatter",
          id: "f",
          x: "revenue",
          y: "orders",
          by: "id",
          color: "color",
          ...(limit ? { limit } : {}),
        },
      ],
    },
  });

async function build(name: string, lines: string[], limit?: number) {
  const p = await project(name, lines, limit);
  const res = await run(p.root, p.project, "f");
  const block = res.data?.blocks.find((x) => x.id === "f") as ScatterData | undefined;
  if (!block?.colors) throw new Error(JSON.stringify(res.diagnostics.map((d) => d.message)));
  return { block, colors: block.colors, diagnostics: res.diagnostics };
}

afterAll(removeProjects);

describe("scatter colour key labels on random data", () => {
  it("keeps labels unique, real values' text, the bucket's count and HM4072's count", async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= (FULL ? 40 : 8); seed++) {
      const rand = random(seed * 7919);
      const extra = 2 + Math.floor(rand() * 6);
      const some = () => 1 + Math.floor(rand() * 8);
      const pool: (string | null)[] = [
        "Other",
        `Other (${some()} more)`,
        `Other (${some()} more values)`,
        `Other (${some()} more) #2`,
        `Other (${some()} more) #3`,
        '"(empty)"',
        "(empty)",
        "(empty) #2",
        '"(empty)" #2',
        null,
        "Retail",
        "Online",
      ];
      const values = pool.filter(() => rand() < 0.6);
      for (let i = 0; values.length < 7 + extra; i++) values.push(`Filler ${i}`);
      const rows: [string, string | null][] = [];
      let id = 0;
      for (const v of values) {
        const n = 1 + Math.floor(rand() * 6);
        for (let j = 0; j < n; j++) {
          const pid = `p${id++}`;
          rows.push([pid, v]);
          if (rand() < 0.15) rows.push([pid, values[Math.floor(rand() * values.length)] ?? null]);
        }
      }
      const lines = ["id,ordered_at,color,amount"];
      for (const [pid, v] of rows) {
        const day = 1 + Math.floor(rand() * 8);
        lines.push(
          [pid, `2026-03-0${day}T10:00:00Z`, csvCell(v), (1 + rand() * 100).toFixed(2)].join(","),
        );
      }
      const limit = rand() < 0.5 ? undefined : 3 + Math.floor(rand() * rows.length);
      const { block, colors, diagnostics } = await build("Fuzz", lines, limit);
      const labels = colors.map((c) => c.label);
      if (new Set(labels).size !== labels.length) {
        failures.push(`${seed}: duplicate labels ${JSON.stringify(labels)}`);
      }
      colors.forEach((c, i) => {
        if (c.slot === 0) {
          const held = new Set(
            block.points.filter((q) => q.group === i).map((q) => JSON.stringify(q.color ?? null)),
          );
          if (!c.label.startsWith(`Other (${held.size} more`)) {
            failures.push(`${seed}: bucket ${c.label} holds ${held.size}`);
          }
        } else if (c.key !== null && String(c.key) !== "(empty)" && c.label !== String(c.key)) {
          failures.push(`${seed}: ${String(c.key)} relabelled ${c.label}`);
        }
      });
      for (const q of block.points) {
        const entry = colors[q.group ?? -1];
        if (!entry) failures.push(`${seed}: point without entry`);
        else if (entry.slot !== 0 && (entry.key ?? null) !== (q.color ?? null)) {
          failures.push(`${seed}: point in the wrong entry`);
        }
      }
      const per = new Map<string, number>();
      for (const q of block.points) {
        per.set(JSON.stringify(q.key), (per.get(JSON.stringify(q.key)) ?? 0) + 1);
      }
      const want = [...per.values()].filter((n) => n > 1).length;
      const hm = diagnostics.find((d) => d.code === "HM4072");
      const got = hm ? Number(hm.message.match(/draws (\d+) categor/)?.[1]) : 0;
      if (got !== want) failures.push(`${seed}: HM4072 ${got}, want ${want} (limit ${limit})`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});

describe("scatter colour bucket next to real values that read like it", () => {
  it("keeps the bucket label unique against every subset of colliding values", async () => {
    const failures: string[] = [];
    const subsets = (xs: string[]) =>
      xs
        .reduce<string[][]>((acc, x) => acc.concat(acc.map((s) => [...s, x])), [[]])
        .filter((s) => s.length > 0);
    for (const n of FULL ? [2, 3, 5] : [3]) {
      const clashing = [
        `Other (${n} more)`,
        `Other (${n} more values)`,
        `Other (${n} more) #2`,
        `Other (${n} more) #3`,
      ];
      for (const sub of subsets(clashing)) {
        const empties: (string | null)[] = [null, "(empty)", '"(empty)"', "(empty) #2"].slice(
          0,
          7 - sub.length,
        );
        const top: (string | null)[] = [...sub, ...empties];
        for (let i = 0; top.length < 7; i++) top.push(`Top ${i}`);
        const lines = ["id,ordered_at,color,amount"];
        let id = 0;
        top.forEach((v, i) => {
          for (let j = 0; j < 20 - i; j++) {
            lines.push([`p${id++}`, "2026-03-02T10:00:00Z", csvCell(v), "5"].join(","));
          }
        });
        for (let i = 0; i < n; i++) {
          lines.push([`p${id++}`, "2026-03-02T10:00:00Z", `Tail ${i}`, "5"].join(","));
        }
        const { colors } = await build("Forced", lines);
        const labels = colors.map((c) => c.label);
        const bucket = colors.find((c) => c.slot === 0);
        const at = `${n} ${JSON.stringify(sub)}`;
        if (labels.length !== 8) failures.push(`${at}: ${labels.length} entries`);
        if (new Set(labels).size !== labels.length)
          failures.push(`${at}: ${JSON.stringify(labels)}`);
        if (!bucket?.label.startsWith(`Other (${n} more`)) failures.push(`${at}: ${bucket?.label}`);
        for (const c of colors) {
          if (c.slot !== 0 && c.key !== null && c.key !== "(empty)" && c.label !== String(c.key)) {
            failures.push(`${at}: ${String(c.key)} relabelled ${c.label}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
