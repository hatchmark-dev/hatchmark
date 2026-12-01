import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ExecutionContext, PlannedQuery, QueryResult } from "../../src/compiler/index.js";
import { createCachedExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type ProjectConfig } from "../../src/spec/index.js";
import { fromYaml, toYaml } from "../yaml.js";
import {
  build,
  cliJson,
  editInPlace,
  entries,
  example,
  LAST,
  removeCacheRoots,
  roots,
} from "./cache.fixture.js";
import { copyProject } from "./fixture.js";

afterAll(removeCacheRoots);

// Every build here also builds the explorer's category picks, each with its period presets and
// custom-range day cubes, so a Global Sales build takes about three times as long as one without.
describe("build cache", { timeout: 90_000 }, () => {
  it("gives byte-identical output cold, warm and with --no-cache, and reuses every query warm", async () => {
    const root = await example();
    const oracle = await build(root, false);
    expect(oracle.code).toBe(0);
    expect(oracle.report.cache).toBeUndefined();
    expect(await entries(root)).toEqual([]);

    const cold = await build(root, true);
    expect(cold.code).toBe(0);
    expect(cold.report.cache).toMatchObject({ enabled: true, hits: 0 });
    expect(cold.report.cache?.misses).toBeGreaterThan(10);
    expect(cold.files).toEqual(oracle.files);

    const warm = await build(root, true);
    expect(warm.report.cache).toMatchObject({
      hits: cold.report.cache?.misses,
      misses: 0,
      written: 0,
    });
    expect(warm.files).toEqual(oracle.files);
    expect((await entries(root)).every((f) => f.endsWith(".parquet"))).toBe(true);
  });

  it("invalidates on a changed byte even when the file keeps its size and modification time", async () => {
    const root = await example();
    const before = await build(root, true);
    await editInPlace(root, LAST, LAST.replace(",paid,", ",void,"));
    const oracle = await build(root, false);
    expect(oracle.files).not.toEqual(before.files);
    const after = await build(root, true);
    expect(after.report.cache?.hits).toBe(0);
    expect(after.files).toEqual(oracle.files);
    const again = await build(root, true);
    expect(again.report.cache?.misses).toBe(0);
    expect(again.files).toEqual(oracle.files);
  });

  it("recomputes only the queries a metric edit changes", async () => {
    const root = await example();
    await build(root, true);
    const file = path.join(root, "metrics", "refund_rate.yaml");
    const metric = fromYaml(await readFile(file, "utf8"));
    metric.label = "Refunds (share of orders)";
    await writeFile(file, toYaml(metric));
    const labelled = await build(root, true);
    expect(labelled.report.cache?.misses).toBe(0);

    const revenue = path.join(root, "metrics", "revenue.yaml");
    const spec = fromYaml(await readFile(revenue, "utf8"));
    spec.filters = [{ column: "status", op: "eq", value: "refunded" }];
    await writeFile(revenue, toYaml(spec));
    const oracle = await build(root, false);
    const fresh = await copyProject(root, "hatchmark-cache-");
    roots.push(fresh);
    const coldEdited = await build(fresh, true);
    const edited = await build(root, true);
    expect(edited.report.cache?.misses).toBeGreaterThan(0);
    expect(edited.report.cache?.hits).toBeGreaterThan(0);
    expect((edited.report.cache?.hits ?? 0) + (edited.report.cache?.misses ?? 0)).toBe(
      coldEdited.report.cache?.misses ?? 0,
    );
    expect(edited.files).toEqual(oracle.files);
  });

  it("invalidates on a reader option in hatchmark.yaml and on appended rows that move latest_data", async () => {
    const root = await example();
    await build(root, true);
    const config = path.join(root, "hatchmark.yaml");
    const project = fromYaml(await readFile(config, "utf8"));
    project.timezone = "Europe/London";
    await writeFile(config, toYaml(project));
    const zoned = await build(root, true);
    expect(zoned.report.cache?.hits).toBe(0);
    expect(zoned.files).toEqual((await build(root, false)).files);

    await appendFile(
      path.join(root, "data", "orders.csv"),
      "999999,2026-11-03T10:00:00Z,C00001,Canada,Americas,Direct,Home,paid,10.00\n",
    );
    const appended = await build(root, true);
    expect(appended.report.cache?.hits).toBe(0);
    expect(appended.files).toEqual((await build(root, false)).files);
  });

  it("treats corrupted, truncated and swapped entries as misses and rewrites them", async () => {
    const root = await example();
    const oracle = await build(root, false);
    await build(root, true);
    const files = (await entries(root)).filter((f) => f.includes(`${path.sep}q${path.sep}`));
    expect(files.length).toBeGreaterThan(3);
    const [a, b, c, d] = files as [string, string, string, string];
    await writeFile(a, "not parquet");
    const bytes = await readFile(b);
    await writeFile(b, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const cBytes = await readFile(c);
    await writeFile(c, await readFile(d));
    await writeFile(d, cBytes);
    const rebuilt = await build(root, true);
    expect(rebuilt.report.cache?.misses).toBe(4);
    expect(rebuilt.files).toEqual(oracle.files);
    const healed = await build(root, true);
    expect(healed.report.cache?.misses).toBe(0);
    expect(healed.files).toEqual(oracle.files);
  });

  it("keeps only the last build's entries", async () => {
    const root = await example();
    await build(root, true);
    const first = await entries(root);
    await editInPlace(root, LAST, LAST.replace(",paid,", ",lost,"));
    await build(root, true);
    const second = await entries(root);
    expect(second.length).toBe(first.length);
    expect(second.filter((f) => first.includes(f))).toEqual([]);
  });

  it("turns itself off when .hatchmark is a symbolic link, and still builds the same output", async () => {
    const root = await example();
    const elsewhere = await mkdtemp(path.join(tmpdir(), "hatchmark-cache-elsewhere-"));
    roots.push(elsewhere);
    await symlink(elsewhere, path.join(root, ".hatchmark"));
    const oracle = await build(root, false);
    const linked = await build(root, true);
    expect(linked.report.cache).toMatchObject({ enabled: false, hits: 0 });
    expect(linked.report.cache?.reason).toContain(".hatchmark");
    expect(linked.files).toEqual(oracle.files);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("explain shows a miss, then a hit after build, then stale with the changed file", async () => {
    const root = await example();
    const explain = async () => {
      const { code, json } = await cliJson([
        "explain",
        "--cwd",
        root,
        "--dashboard",
        "sales",
        "--block",
        "revenue",
      ]);
      expect(code).toBe(0);
      return (json as { queries: { cache?: Record<string, unknown> }[] }).queries.map(
        (q) => q.cache,
      );
    };
    expect((await explain()).every((c) => c?.status === "miss")).toBe(true);
    expect(await entries(root)).toEqual([]);
    await build(root, true);
    const hits = await explain();
    expect(hits.length).toBeGreaterThan(0);
    for (const c of hits) {
      expect(c).toMatchObject({
        status: "hit",
        data: [{ source: "orders", file: "data/orders.csv" }],
      });
      expect(typeof c?.stored_at).toBe("string");
    }
    await editInPlace(root, LAST, LAST.replace(",paid,", ",gone,"));
    for (const c of await explain()) {
      expect(c).toMatchObject({
        status: "stale",
        changed: ["data"],
        changed_files: ["data/orders.csv"],
      });
    }
  });
});

describe("cached executor", () => {
  const config: ProjectConfig = {
    ...PROJECT_DEFAULTS,
    name: "t",
    sources: { t: { type: "csv", path: "data/t.csv" } },
  } as unknown as ProjectConfig;
  const query = {
    id: "q_test",
    source: "t",
    input: { type: "csv", path: "data/t.csv" },
    measures: [],
  } as unknown as PlannedQuery;
  const context = {
    asOf: "2026-10-31",
    timezone: "UTC",
    anchors: {},
    bindings: {},
  } as unknown as ExecutionContext;

  async function project(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "hatchmark-cache-unit-"));
    roots.push(root);
    await mkdir(path.join(root, "data"));
    await writeFile(path.join(root, "data", "t.csv"), "a\n1\n");
    return root;
  }

  const fake = (result: QueryResult, onExecute?: () => Promise<void>) => ({
    execute: async () => {
      await onExecute?.();
      return structuredClone(result);
    },
    horizon: async () => ({ latest: "2026-10-31", date: true, naive: false }),
    close: async () => {},
  });

  const roundTrip = async (root: string, result: QueryResult): Promise<QueryResult> => {
    const writer = await createCachedExecutor({
      root,
      config,
      createInner: async () => fake(result),
    });
    await writer.execute(query, context);
    await writer.close();
    const reader = await createCachedExecutor({
      root,
      config,
      createInner: async () => fake({ columns: [], rows: [] }),
    });
    const back = await reader.execute(query, context);
    expect(reader.stats().hits).toBe(1);
    await reader.close();
    return back;
  };

  it("round-trips every value the executor returns exactly, key order included", async () => {
    const root = await project();
    const result: QueryResult = {
      columns: [
        { name: "s", type: "string" },
        { name: "n", type: "number" },
        { name: "b", type: "boolean" },
        { name: "mixed", type: "number" },
        { name: "nulls", type: "null" },
        { name: "odd", type: "string" },
        { name: "x__sum", type: "number" },
      ],
      rows: [
        ["", -0, true, 1, null, "\ud800 lone", 5e-324],
        [null, 1.7976931348623157e308, false, "12345678901234567890", null, "a\u0000b", 0.1 + 0.2],
        ["日本 \u{1F600}", -1e-300, null, null, null, null, null],
        ["x", 9007199254740991, true, 2.5, null, "ok", -123.456],
      ],
      groupingSet: [0, 1, 2, 2],
      imprecise: [{ column: "x", maxAbs: 1.5e16 }],
      large: [{ metric: "x", maxAbs: 2e13 }],
    };
    const back = await roundTrip(root, result);
    expect(JSON.stringify(back)).toBe(JSON.stringify(result));
    expect(Object.keys(back)).toEqual(Object.keys(result));
    back.rows.forEach((row, r) => {
      row.forEach((value, i) => {
        expect(Object.is(value, result.rows[r]?.[i])).toBe(true);
      });
    });
  });

  it("round-trips an empty result and one without grouping sets", async () => {
    const root = await project();
    const empty: QueryResult = { columns: [{ name: "v", type: "number" }], rows: [] };
    expect(await roundTrip(root, empty)).toEqual(empty);
    const root2 = await project();
    const none: QueryResult = { columns: [], rows: [[]] };
    expect(await roundTrip(root2, none)).toEqual(none);
  });

  it("computes from a snapshot, so an edit and its undo during the build store nothing wrong", async () => {
    const root = await project();
    const file = path.join(root, "data", "t.csv");
    const value = async (at: string) =>
      Number((await readFile(path.join(at, "data", "t.csv"), "utf8")).split("\n")[1]);
    const executor = await createCachedExecutor({
      root,
      config,
      createInner: async (at) => ({
        execute: async () => {
          await writeFile(file, "a\n2\n");
          const v = await value(at);
          await writeFile(file, "a\n1\n");
          return { columns: [{ name: "v", type: "number" }], rows: [[v]] };
        },
        horizon: async () => ({ date: true, naive: false }),
        close: async () => {},
      }),
    });
    expect((await executor.execute(query, context)).rows).toEqual([[1]]);
    await executor.close();
    expect(await readdir(path.join(root, ".hatchmark", "tmp"))).toEqual([]);
    const reader = await createCachedExecutor({
      root,
      config,
      createInner: async () => fake({ columns: [], rows: [] }),
    });
    expect((await reader.execute(query, context)).rows).toEqual([[1]]);
    expect(reader.stats().hits).toBe(1);
    await reader.close();
  });

  it("keys on the execution context: another as-of date is a miss", async () => {
    const root = await project();
    const result: QueryResult = { columns: [{ name: "v", type: "number" }], rows: [[1]] };
    await roundTrip(root, result);
    const executor = await createCachedExecutor({
      root,
      config,
      createInner: async () => fake(result),
    });
    await executor.execute(query, { ...context, asOf: "2026-11-01" });
    await executor.execute(query, { ...context, bindings: { region: ["EMEA"] } });
    expect(executor.stats()).toMatchObject({ hits: 0, misses: 2 });
    await executor.close();
  });

  it("refuses to serve a plan made for another hatchmark.yaml", async () => {
    const root = await project();
    const result: QueryResult = { columns: [{ name: "v", type: "number" }], rows: [[1]] };
    await roundTrip(root, result);
    const other = { ...query, input: { type: "csv", path: "data/t.csv", delimiter: ";" } };
    const executor = await createCachedExecutor({
      root,
      config,
      createInner: async () => fake(result),
    });
    await executor.execute(other as PlannedQuery, context);
    expect(executor.stats()).toMatchObject({ hits: 0, misses: 1 });
    await executor.close();
  });
});
