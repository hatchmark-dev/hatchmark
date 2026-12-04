import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { tableCsv } from "@hatchmark/render/interact/table.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BarData,
  type BlockData,
  combinedState,
  crossKey,
  type KpiData,
  type MapData,
  type SegmentData,
  stateKey,
  type TableData,
} from "../../src/compiler/index.js";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { nodeMcpHost } from "../../src/node/index.js";
import { createApi } from "../../src/serve/api.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { serveBuild } from "../serve/built.js";
import {
  buildProject,
  loadAt,
  metric,
  Oracle,
  removeProjects,
  run,
  writeProject,
} from "./fixture.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
afterAll(removeProjects);

const BOM = "\uFEFF";
const CHANNELS = ["Email", `${BOM}Email`, `${BOM}${BOM}Email`, "Paid", `${BOM}Paid`, BOM];
const STATES = ["Texas", `${BOM}Texas`, "TX", "California"];
const PERIOD = { asOf: "2026-05-14", range: "last_30_days", compare: "none" };

const hex = (value: unknown) =>
  [...new TextEncoder().encode(String(value))].map((b) => b.toString(16).padStart(2, "0")).join("");

const decodeEntities = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

let root = "";
let truth: Map<string, number>;
let texas = 0;

const page = async (dashboard: string) => {
  const html = await readFile(path.join(root, "dist", dashboard, "index.html"), "utf8");
  const embedded = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  )?.[1];
  return { html, segments: readSegments(JSON.parse(embedded ?? "null")) as SegmentData };
};

const kpiValue = (blocks: readonly BlockData[], id: string) =>
  (blocks.find((b) => b.id === id) as KpiData | undefined)?.value;

beforeAll(async () => {
  const rows = ["ordered_at,channel,state,amount"];
  CHANNELS.forEach((channel, i) => {
    STATES.forEach((state, j) => {
      rows.push(`2026-05-${10 + j}T12:00:00Z,"${channel}","${state}",${2 ** (i * 4 + j)}`);
    });
  });
  const revenue = { type: "aggregate", table: "orders", time: "ordered_at", column: "amount" };
  const w = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "bom",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": `${rows.join("\n")}\n`,
    "metrics/revenue.yaml": metric({ ...revenue, aggregate: "sum" }),
    "metrics/channels.yaml": metric({ ...revenue, aggregate: "count_distinct", column: "channel" }),
    "dashboards/multi.yaml": {
      title: "Multi",
      period: PERIOD,
      filters: [{ type: "select", id: "channel", column: "channel", multiple: true }],
      blocks: [
        { type: "kpi", id: "k", metric: "revenue" },
        { type: "kpi", id: "n", metric: "channels" },
      ],
    },
    "dashboards/cf.yaml": {
      title: "Crossfilter",
      period: PERIOD,
      blocks: [
        { type: "kpi", id: "k", metric: "revenue" },
        { type: "bar", id: "b", metrics: ["revenue"], by: "channel" },
        { type: "kpi", id: "n", metric: "channels" },
      ],
    },
    "dashboards/d.yaml": {
      title: "Blocks",
      period: PERIOD,
      filters: [{ type: "select", id: "channel", column: "channel" }],
      blocks: [
        { type: "kpi", id: "k", metric: "revenue" },
        { type: "bar", id: "b", metrics: ["revenue"], by: "channel" },
        { type: "table", id: "t", by: ["channel"], metrics: ["revenue"] },
        { type: "table", id: "top", by: ["channel"], metrics: ["revenue"], limit: 2, other: true },
        { type: "map", id: "m", geo: "us-states", region: "state", value: "revenue" },
      ],
    },
  });
  root = w.root;
  const csv = `read_csv('${path.join(root, "orders.csv")}', all_varchar = true, types = {'amount': 'BIGINT'})`;
  const oracle = await Oracle.open();
  const sums = await oracle.rows(
    `SELECT hex(encode(channel)) AS k, sum(amount)::BIGINT AS v FROM ${csv} GROUP BY channel`,
  );
  truth = new Map(sums.map((r) => [String(r.k).toLowerCase(), Number(r.v)]));
  const [tx] = await oracle.rows(
    `SELECT sum(amount)::BIGINT AS v FROM ${csv} WHERE state IN ('Texas', chr(65279) || 'Texas', 'TX')`,
  );
  texas = Number(tx?.v);
  oracle.close();
  expect(truth.size).toBe(CHANNELS.length);
  expect((await buildProject(root)).code).toBe(0);
});

describe("values that differ only by a leading byte-order mark stay apart on every output path", () => {
  it("bar categories, table rows, the Other row and region totals match a byte-level SQL oracle", async () => {
    const { project } = await loadAt(root);
    const result = await run(root, project, "d");
    const block = <T>(id: string) => result.data?.blocks.find((b) => b.id === id) as T;

    const bar = block<BarData>("b");
    const categories = bar.axis.kind === "category" ? bar.axis.categories : [];
    expect(new Map(categories.map((c, i) => [hex(c), bar.series[0]?.values[i]]))).toEqual(truth);

    const table = block<TableData>("t");
    expect(new Map(table.rows.map((r) => [hex(r.keys[0]), r.values.revenue]))).toEqual(truth);
    expect(table.total?.values.revenue).toBe([...truth.values()].reduce((a, b) => a + b, 0));

    const top = block<TableData>("top");
    const sorted = [...truth.entries()].sort((a, b) => b[1] - a[1]);
    const shown = top.rows.filter((r) => r.kind !== "other");
    expect(shown.map((r) => [hex(r.keys[0]), r.values.revenue])).toEqual(sorted.slice(0, 2));
    expect(top.rows.filter((r) => r.kind === "other").map((r) => r.values.revenue)).toEqual([
      sorted.slice(2).reduce((a, [, v]) => a + v, 0),
    ]);

    expect(block<MapData>("m").regions.find((r) => r.id === "TX")?.value).toBe(texas);
  });

  it("select options and every select state match the oracle, fresh and from the build cache", async () => {
    for (const pass of ["fresh", "cached"]) {
      if (pass === "cached") expect((await buildProject(root)).code).toBe(0);
      const { segments } = await page("d");
      const options = segments.selects?.[0]?.options ?? [];
      expect(new Set(options.map((o) => hex(o.key))), pass).toEqual(new Set(truth.keys()));
      for (const o of options) {
        const state = segments.states[stateKey([[String(o.key)]], "")];
        expect(kpiValue(state?.data.blocks ?? [], "k"), `${pass} ${hex(o.key)}`).toBe(
          truth.get(hex(o.key)),
        );
      }
    }
  });

  it("table row keys and the table's CSV export keep every key apart", async () => {
    const { html } = await page("d");
    const keys = [...html.matchAll(/<th scope="row" class="hm-key[^"]*"[^>]*data-v="([^"]*)"/g)]
      .map((m) => decodeEntities(m[1] ?? ""))
      .filter((k) => k !== "Total" && k !== "" && k !== "Other");
    expect(new Set(keys.map(hex))).toEqual(new Set(truth.keys()));

    const table =
      html.match(
        /<table[^>]*>(?:(?!<\/table>).)*?data-v="Total"(?:(?!<\/table>).)*<\/table>/s,
      )?.[0] ?? "";
    const cells = (tr: string) =>
      [...tr.matchAll(/<(th|td)((?:\s[^>]*)?)>(.*?)<\/\1>/gs)].map((m) => {
        const attrs = new Map(
          [...(m[2] ?? "").matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [
            a[1],
            decodeEntities(a[2] ?? ""),
          ]),
        );
        return {
          colSpan: Number(attrs.get("colspan") ?? 1),
          dataset: { csv: attrs.get("data-csv") },
          textContent: decodeEntities((m[3] ?? "").replace(/<[^>]*>/g, "")),
          getAttribute: (name: string) => attrs.get(name) ?? null,
          classList: { contains: (c: string) => (attrs.get("class") ?? "").split(" ").includes(c) },
        };
      });
    const section = (tag: string) =>
      [
        ...(table.match(new RegExp(`<${tag}>(.*?)</${tag}>`, "s"))?.[1] ?? "").matchAll(
          /<tr[^>]*>(.*?)<\/tr>/gs,
        ),
      ].map((m) => ({ cells: cells(m[1] ?? "") }));
    const csv = tableCsv({
      tHead: { rows: section("thead") },
      tBodies: [{ rows: section("tbody") }],
      tFoot: { rows: section("tfoot") },
    } as never);
    const exported = csv
      .trim()
      .split("\r\n")
      .slice(1, -1)
      .map((line) => line.replace(/,[^,]*$/, "").replace(/^"(.*)"$/s, "$1"));
    expect(new Set(exported.map(hex))).toEqual(new Set(truth.keys()));
  });

  it("a crossfilter pick on a bar category answers with that category's number", async () => {
    const { segments } = await page("cf");
    const cross = segments.crossfilter?.find((c) => c.blocks.includes("b"));
    expect(new Set(cross?.options.map((o) => hex(o.key)))).toEqual(new Set(truth.keys()));
    for (const o of cross?.options ?? []) {
      const pick = segments.picks?.[crossKey(stateKey([], ""), cross?.id ?? "", String(o.key))];
      const blocks = pick?.blocks[""] ?? [];
      expect(kpiValue(blocks, "k"), hex(o.key)).toBe(truth.get(hex(o.key)));
      expect(kpiValue(blocks, "n"), hex(o.key)).toBe(1);
    }
  });

  it("a multiple select combined in the browser keeps each set's sum and distinct count", async () => {
    const { segments } = await page("multi");
    const combine = segments.combine;
    if (combine === undefined) throw new Error("the page embeds no combinable select states");
    const options = segments.selects?.[0]?.options ?? [];
    expect(new Set(options.map((o) => hex(o.key)))).toEqual(new Set(truth.keys()));
    const sets = [
      ["Email", `${BOM}Email`],
      [`${BOM}Email`, `${BOM}${BOM}Email`],
      ["Paid", `${BOM}Paid`, BOM],
      CHANNELS,
    ];
    for (const set of sets) {
      const label = set.map(hex).join("+");
      const picked = options.filter((o) => set.includes(String(o.key)));
      expect(picked.map((o) => hex(o.key)).sort(), label).toEqual(set.map(hex).sort());
      const state = combinedState(
        combine,
        stateKey([[]], ""),
        { channel: picked.map((o) => String(o.key)) },
        { channel: picked.map((o) => o.value) },
      );
      const blocks = state?.data.blocks ?? [];
      expect(kpiValue(blocks, "k"), label).toBe(
        set.reduce((a, k) => a + (truth.get(hex(k)) ?? 0), 0),
      );
      expect(kpiValue(blocks, "n"), label).toBe(set.length);
    }
  });

  it("the serve API lists every option and answers each with its own number", async () => {
    const out = await serveBuild(root);
    const api = createApi(
      { current: () => out, build: () => "b", freshness: () => undefined },
      { tokens: [], allowedOrigins: [] },
    );
    const server = createServer((req, res) => {
      void api(req, res, new URL(req.url ?? "/", "http://localhost"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      const get = async (route: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1${route}`);
        return { status: res.status, body: await res.json() };
      };
      const info = (await get("/dashboards/d")).body as {
        filters: { selects: { id: string; options: string[] }[] };
      };
      const listed = info.filters.selects.find((s) => s.id === "channel")?.options ?? [];
      expect(new Set(listed.map(hex))).toEqual(new Set(truth.keys()));
      for (const key of CHANNELS) {
        const answer = await get(`/dashboards/d/blocks/k?${new URLSearchParams({ channel: key })}`);
        expect(answer.status, hex(key)).toBe(200);
        expect(answer.body.block.value, hex(key)).toBe(truth.get(hex(key)));
      }
    } finally {
      server.close();
    }
  });

  it("an MCP query keeps one row per key in its structured answer and its text, and filters on each", async () => {
    type Answer = {
      isError?: boolean;
      content: { text: string }[];
      structuredContent?: {
        rows?: { items: { key: { channel: string }; values: { revenue: { value: number } } }[] };
        values?: { value: number }[];
      };
    };
    const [client, transport] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), { transport });
    const c = new Client(
      { name: "t", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await c.connect(client);
    try {
      const grouped = (await c.callTool({
        name: "query_metric",
        arguments: { metrics: ["revenue"], by: ["channel"], range: "all_time", compare: "none" },
      })) as Answer;
      expect(grouped.isError ?? false).toBe(false);
      const items = grouped.structuredContent?.rows?.items ?? [];
      expect(new Map(items.map((i) => [hex(i.key.channel), i.values.revenue.value]))).toEqual(
        truth,
      );
      const textRows = (grouped.content[0]?.text ?? "")
        .split("\n")
        .filter((line) => line.startsWith("|"))
        .slice(2)
        .filter((line) => !line.startsWith("| Total |"));
      expect(textRows).toHaveLength(truth.size);
      for (const key of CHANNELS) {
        const filtered = (await c.callTool({
          name: "query_metric",
          arguments: {
            metrics: ["revenue"],
            range: "all_time",
            compare: "none",
            filters: [{ column: "channel", op: "eq", value: key }],
          },
        })) as Answer;
        expect(filtered.isError ?? false, JSON.stringify(filtered.content)).toBe(false);
        expect(filtered.structuredContent?.values?.[0]?.value, hex(key)).toBe(truth.get(hex(key)));
      }
    } finally {
      await c.close();
      await handle.close();
    }
  });

  it.each([
    [
      "us-states",
      ["06", `${BOM}06`, "6", "California", `${BOM}California`],
      "CA",
      [0, 2, 3, 4],
      [1],
    ],
    ["japan-prefectures", ["北海道", `${BOM}北海道`, "Hokkaido"], "01", [0, 1, 2], []],
  ] as const)(
    "%s: region totals add every spelling of a region once and report the rest as unmatched",
    async (geo, keys, region, into, unmatched) => {
      const rows = [
        "id,d,amount,state",
        ...keys.map((k, i) => `${i},2026-05-10,${10 ** i},"${k}"`),
      ];
      const w = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "regions",
          timezone: "UTC",
          sources: { s: { type: "csv", path: "s.csv" } },
        },
        "s.csv": `${rows.join("\n")}\n`,
        "metrics/amount.yaml": metric({
          type: "aggregate",
          table: "s",
          time: "d",
          aggregate: "sum",
          column: "amount",
        }),
        "dashboards/x.yaml": {
          title: "x",
          period: { asOf: "2026-05-10", range: "all_time", compare: "none" },
          blocks: [{ type: "map", id: "m", geo, region: "state", value: "amount" }],
        },
      });
      const result = await run(w.root, w.project, "x");
      const map = result.data?.blocks.find((b) => b.type === "map") as MapData;
      expect(map.regions).toHaveLength(1);
      expect(map.regions[0]?.id.endsWith(region), map.regions[0]?.id).toBe(true);
      expect(map.regions[0]?.value).toBe(into.reduce<number>((a, i) => a + 10 ** i, 0));
      expect(
        map.match
          .filter((m) => m.region === null || m.region === undefined)
          .map((m) => hex(m.key))
          .sort(),
      ).toEqual(unmatched.map((i) => hex(keys[i])).sort());
      expect(new Set(map.match.map((m) => hex(m.key))).size).toBe(keys.length);
    },
  );
});
