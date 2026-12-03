import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it } from "vitest";
import "../../src/node/duckdb.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { Oracle, removeProjects, run, writeProject } from "./fixture.js";

const BOM = "\uFEFF";

afterAll(removeProjects);

const hex = (value: string) =>
  [...new TextEncoder().encode(value)].map((b) => b.toString(16).padStart(2, "0")).join("");

describe("strings read from DuckDB keep a leading byte-order mark", () => {
  it("keeps chr(65279) in VARCHAR, LIST, ARRAY, STRUCT, MAP, UNION and VARIANT values", async () => {
    const connection = await (await DuckDBInstance.create(":memory:")).connect();
    const v = "chr(65279) || 'X'";
    const reader = await connection.runAndReadAll(
      `SELECT ${v} AS v, [${v}] AS l, [${v}]::VARCHAR[1] AS a, {'s': ${v}} AS s, MAP {${v}: ${v}} AS m, union_value(t := ${v}) AS u, (${v})::VARIANT AS va`,
    );
    const value = `${BOM}X`;
    expect(reader.getRows()[0]?.[0]).toBe(value);
    expect(reader.getRowObjectsJS()).toEqual([
      {
        v: value,
        l: [value],
        a: [value],
        s: { s: value },
        m: [{ key: value, value }],
        u: { tag: "t", value },
        va: value,
      },
    ]);
    connection.closeSync();
  });

  it("keeps a group key with a leading byte-order mark apart from the same key without it", async () => {
    const keys = ["Texas", `${BOM}Texas`, `${BOM}${BOM}Texas`, `${BOM}`, "北海道", `${BOM}北海道`];
    const lines = ["id,d,amount,state"];
    keys.forEach((key, i) => {
      for (let k = 0; k <= i; k++) lines.push(`${i * 100 + k},2026-11-20,1,"${key}"`);
    });
    const w = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "bom",
        timezone: "UTC",
        sources: { s: { type: "csv", path: "s.csv" } },
      },
      "s.csv": `${lines.join("\n")}\n`,
      "metrics/rows.yaml": {
        label: "Rows",
        format: { type: "number" },
        better: "up",
        type: "aggregate",
        table: "s",
        time: "d",
        aggregate: "sum",
        column: "amount",
      },
      "dashboards/x.yaml": {
        title: "x",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        blocks: [{ type: "map", id: "m", geo: "us-states", region: "state", value: "rows" }],
      },
    });
    const result = await run(w.root, w.project, "x");
    const map = result.data?.blocks.find((b) => b.type === "map") as MapData;
    const reported = Object.fromEntries(map.match.map((m) => [hex(String(m.key)), m.rows]));

    const oracle = await Oracle.open();
    const truth = await oracle.rows(
      `SELECT hex(encode(state)) AS key, count(*) AS n FROM read_csv('${path.join(w.root, "s.csv")}', all_varchar = true) GROUP BY state`,
    );
    oracle.close();
    expect(truth).toHaveLength(keys.length);
    expect(reported).toEqual(
      Object.fromEntries(truth.map((t) => [String(t.key).toLowerCase(), t.n])),
    );
  });
});
