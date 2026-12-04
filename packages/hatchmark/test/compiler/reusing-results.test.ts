import { describe, expect, it } from "vitest";
import {
  type DashboardExecutor,
  type ExecutionContext,
  type PlannedQuery,
  type QueryResult,
  reusingResults,
} from "../../src/compiler/index.js";

const context = (bindings: Record<string, unknown>, asOf = "2026-10-31") =>
  ({
    asOf,
    timezone: "UTC",
    anchors: { week: "monday", quarter: "01-01", year: "01-01" },
    bindings,
  }) as unknown as ExecutionContext;

const query = (id: string, params: string[], aggregate = "sum") =>
  ({
    id,
    source: "t",
    measures: [
      { metric: "m", components: [{ id: "c", aggregate, column: "amount", filters: [] }] },
    ],
    params: params.map((p) => ({ id: p, kind: "select", column: p })),
  }) as unknown as PlannedQuery;

function counting(fail = new Set<string>()) {
  const calls: string[] = [];
  let n = 0;
  const run = (q: PlannedQuery, c: ExecutionContext): QueryResult => {
    const key = `${q.id} ${JSON.stringify(c.bindings)} ${c.asOf}`;
    if (fail.has(key)) {
      fail.delete(key);
      throw new Error(`failed ${key}`);
    }
    n += 1;
    return { columns: [{ name: "c", type: "number" }], rows: [[n]] };
  };
  const executor: DashboardExecutor = {
    horizon: async () => ({ date: false, naive: false }),
    execute: async (q, c) => {
      calls.push(`execute ${q.id} ${JSON.stringify(c.bindings)}`);
      return run(q, c);
    },
    executeMany: async (q, cs) => {
      calls.push(`many ${q.id} ${cs.map((c) => JSON.stringify(c.bindings)).join(" ")}`);
      return cs.map((c) => run(q, c));
    },
  };
  return { executor, calls };
}

describe("reusingResults", () => {
  it("runs a query once across contexts that differ only in filters it does not have", async () => {
    const { executor, calls } = counting();
    const reusing = reusingResults(executor);
    const q = query("q", ["region"]);
    const a = await reusing.execute(q, context({ region: ["East"], channel: ["Email"] }));
    const b = await reusing.execute(q, context({ region: ["East"], channel: ["Social"] }));
    expect(b).toBe(a);
    expect(calls).toEqual(['execute q {"region":["East"],"channel":["Email"]}']);
  });

  it("runs again when a filter of the query, the context or the query differ", async () => {
    const { executor, calls } = counting();
    const reusing = reusingResults(executor);
    await reusing.execute(query("q", ["region"]), context({ region: ["East"] }));
    await reusing.execute(query("q", ["region"]), context({ region: ["West"] }));
    await reusing.execute(query("q", ["region"]), context({ region: ["East"] }, "2026-11-30"));
    await reusing.execute(query("r", ["region"]), context({ region: ["East"] }));
    expect(calls).toHaveLength(4);
  });

  it("always runs raw SQL", async () => {
    const { executor, calls } = counting();
    const reusing = reusingResults(executor);
    const q = query("q", [], "sql");
    await reusing.execute(q, context({}));
    await reusing.execute(q, context({}));
    await reusing.executeMany?.(q, [context({}), context({})]);
    expect(calls).toEqual(["execute q {}", "execute q {}", "many q {} {}"]);
  });

  it("sends only the contexts it has no result for to executeMany, once each, in order", async () => {
    const { executor, calls } = counting();
    const reusing = reusingResults(executor);
    const q = query("q", ["region"]);
    const east = await reusing.execute(q, context({ region: ["East"] }));
    const results = await reusing.executeMany?.(q, [
      context({ region: ["West"] }),
      context({ region: ["East"], channel: ["Email"] }),
      context({ region: ["North"] }),
      context({ region: ["West"], channel: ["Email"] }),
    ]);
    expect(calls).toEqual([
      'execute q {"region":["East"]}',
      'many q {"region":["West"]} {"region":["North"]}',
    ]);
    expect(results?.map((r) => r.rows[0]?.[0])).toEqual([2, east.rows[0]?.[0], 3, 2]);
  });

  it("runs a query again after it failed", async () => {
    const { executor, calls } = counting(new Set(['q {"region":["East"]} 2026-10-31']));
    const reusing = reusingResults(executor);
    const q = query("q", ["region"]);
    await expect(reusing.execute(q, context({ region: ["East"] }))).rejects.toThrow("failed");
    expect((await reusing.execute(q, context({ region: ["East"] }))).rows).toEqual([[1]]);
    expect(calls).toHaveLength(2);
  });
});
