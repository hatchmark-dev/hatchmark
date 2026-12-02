import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { expect, it, vi } from "vitest";
import type { SegmentData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 300_000 });
const PERIOD = { asOf: "2026-06-30", range: "last_12_months", compare: "previous_period" };
const q = (v: string) => "'" + v.replaceAll("'", "''") + "'";
const seg = (html: string): SegmentData =>
  readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "{}",
    ),
  );
const report = (b: any) =>
  JSON.stringify(
    (b.report?.diagnostics ?? [])
      .filter((d: any) => d.code !== "HM4010")
      .map((d: any) => d.code + " " + d.message.slice(0, 250)),
  );

it("timestamp column in a duckdb database source", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "dbts",
      timezone: "UTC",
      sources: { facts: { type: "duckdb", path: "data/w.duckdb", table: "facts" } },
    },
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "ordered_at",
      aggregate: "count",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: PERIOD,
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "table", id: "by_ts", by: ["ts"], metrics: ["orders"] },
      ],
    },
  });
  await mkdir(path.join(root, "data"), { recursive: true });
  const o = await Oracle.open();
  await o.run("ATTACH " + q(path.join(root, "data/w.duckdb")) + " AS w");
  await o.run(
    "CREATE TABLE w.facts AS SELECT TIMESTAMPTZ '2026-06-01 10:00:00+00' + INTERVAL (i) DAY AS ordered_at, TIMESTAMP '2026-01-01 10:00:00' + INTERVAL (i % 3) HOUR AS ts FROM range(10) r(i)",
  );
  await o.run("DETACH w");
  o.close();
  const b = await buildProject(root, ["--no-cache"]);
  expect(b.code).toBe(0);
});

it("timestamp column read through a lookup source", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "lkts",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        customers: { type: "csv", path: "data/customers.csv" },
        enriched: {
          type: "lookup",
          from: "orders",
          lookups: [{ table: "customers", key: { customer_id: "customer_id" } }],
        },
      },
    },
    "data/orders.csv":
      "ordered_at,customer_id,amount\n2026-06-01T10:00:00Z,1,5\n2026-06-02T10:00:00Z,2,7\n2026-06-03T10:00:00Z,1,9\n",
    "data/customers.csv":
      "customer_id,signed_up_at\n1,2026-01-01 10:00:00\n2,2026-02-01 11:30:00\n",
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "enriched",
      time: "ordered_at",
      aggregate: "count",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: PERIOD,
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "table", id: "by_signup", by: ["customers.signed_up_at"], metrics: ["orders"] },
      ],
    },
  });
  const b = await buildProject(root, ["--no-cache"]);
  expect(b.code).toBe(0);
});

it("category column with another type in a second source", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "mix",
      timezone: "UTC",
      sources: {
        facts: { type: "csv", path: "data/facts.csv" },
        other: { type: "csv", path: "data/other.csv" },
      },
    },
    "data/facts.csv":
      "ordered_at,chan\n2026-06-01T10:00:00Z,1\n2026-06-02T10:00:00Z,2\n2026-06-03T10:00:00Z,x\n",
    "data/other.csv":
      "ordered_at,chan\n2026-06-01T10:00:00Z,1\n2026-06-02T10:00:00Z,2\n2026-06-03T10:00:00Z,2\n",
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "facts",
      time: "ordered_at",
      aggregate: "count",
    }),
    "metrics/others.yaml": metric({
      type: "aggregate",
      table: "other",
      time: "ordered_at",
      aggregate: "count",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: PERIOD,
      blocks: [
        { type: "kpi", id: "k1", metric: "orders" },
        { type: "kpi", id: "k2", metric: "others" },
        { type: "bar", id: "by_chan", metrics: ["orders"], by: "chan" },
      ],
    },
  });
  const b = await buildProject(root, ["--no-cache"]);
  const s = seg(await readFile(path.join(root, "dist/d/index.html"), "utf8").catch(() => ""));
  expect(b.code).toBe(0);
});
