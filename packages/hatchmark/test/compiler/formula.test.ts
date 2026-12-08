import { describe, expect, it } from "vitest";
import {
  evaluateExpression,
  expressionRefs,
  formulaExpression,
} from "../../src/compiler/expression.js";
import { type MeasureExpression, planDashboard } from "../../src/compiler/index.js";
import { parseExpr } from "../../src/spec/index.js";
import { METRICS, projectFrom } from "../spec/helpers.js";

const ref = (metric: string): MeasureExpression => ({ op: "ref", queryId: "q", metric });

function value(expr: string, values: Record<string, number | null>): number | null {
  const parsed = parseExpr(expr, "formula");
  if (!parsed.ok) throw new Error(parsed.error.message);
  const node = formulaExpression(parsed.expr, ref, expr);
  if (node === undefined) throw new Error("not a formula");
  return evaluateExpression(node, (r) => values[r.metric] ?? null);
}

describe("formula evaluation after aggregation", () => {
  it.each([
    ["a - b", { a: 103, b: 5 }, 98],
    ["a + b * 2", { a: 1, b: 3 }, 7],
    ["(a + b) * 2", { a: 1, b: 3 }, 8],
    ["a - b - c", { a: 10, b: 3, c: 2 }, 5],
    ["a / b / c", { a: 12, b: 3, c: 2 }, 2],
    ["-a + b", { a: 4, b: 1 }, -3],
    ["--a", { a: 4 }, 4],
    ["a * 0.6", { a: 10 }, 6],
    ["abs(a - b)", { a: 1, b: 4 }, 3],
    ["min(a, b, c)", { a: 3, b: -1, c: 2 }, -1],
    ["max(a, b)", { a: 3, b: 7 }, 7],
    ["coalesce(a, b, 9)", { a: null, b: null }, 9],
    ["coalesce(a, b)", { a: null, b: 0 }, 0],
    ["coalesce(a, 1) / b", { a: 0, b: 4 }, 0],
    ["100", {}, 100],
  ])("%s with %j is %s", (expr, values, want) => {
    expect(value(expr, values)).toBe(want);
  });

  it("gives null for a division by zero and for any null operand outside coalesce", () => {
    expect(value("a / b", { a: 1, b: 0 })).toBeNull();
    expect(value("a / (b - b)", { a: 1, b: 7 })).toBeNull();
    expect(value("a - b", { a: 1, b: null })).toBeNull();
    expect(value("a * 0", { a: null })).toBeNull();
    expect(value("abs(a)", { a: null })).toBeNull();
    expect(value("min(a, b)", { a: null, b: 1 })).toBeNull();
    expect(value("max(a, b)", { a: 2, b: null })).toBeNull();
    expect(value("coalesce(a / b, 0)", { a: 1, b: 0 })).toBe(0);
  });

  it("adds, subtracts and multiplies the decimals the values spell, rounded once", () => {
    expect(value("a + b", { a: 0.1, b: 0.2 })).toBe(0.3);
    expect(value("a - b", { a: 1234.56, b: 0.1 })).toBe(1234.46);
    expect(value("a * 3", { a: 0.1 })).toBe(0.3);
    expect(value("a * b", { a: 1.1, b: 1.1 })).toBe(1.21);
    expect(value("a + b", { a: 1e21, b: 1 })).toBe(1e21);
    expect(value("a - b", { a: 1e-7, b: 3e-8 })).toBe(7e-8);
    expect(value("a + b", { a: 2 ** 53, b: 1 })).toBe(2 ** 53);
    expect(value("a * b", { a: 1e200, b: 1e200 })).toBe(Number.POSITIVE_INFINITY);
    expect(Object.is(value("-a", { a: 0 }), 0)).toBe(true);
    expect(value("(a + 0.00001) - a", { a: 1000000000000.25 })).toBe(0.00001);
    expect(value("(a + b) * 3 - a * 3", { a: 1e15, b: 0.1 })).toBe(0.3);
    expect(value("abs(-a + 0.000001) - a", { a: 123456789012.5 })).toBe(-0.000001);
    expect(value("max(a + 0.001, a) - a", { a: 99999999999999.9 })).toBe(0.001);
    expect(value("min(a + 0.001, a) - a", { a: 99999999999999.9 })).toBe(0);
    expect(value("coalesce(b, a + 0.01) - a", { a: 4503599627370495.5, b: null })).toBe(0.01);
    expect(value("a / 3 * 3", { a: 1 })).toBe(1);
    expect(value("9007199254740993 - 9007199254740992", {})).toBe(1);
    expect(value("0.10000000000000000001 * 10 - 1", {})).toBe(1e-19);
  });

  it("keeps a number's written digits only when its value cannot hold them", () => {
    const node = (text: string) => {
      const parsed = parseExpr(text, "formula");
      if (!parsed.ok) throw new Error("parse");
      return formulaExpression(parsed.expr, ref, text);
    };
    expect(node("1.50")).toEqual({ op: "number", value: 1.5 });
    expect(node("9007199254740993")).toEqual({
      op: "number",
      value: 9007199254740992,
      text: "9007199254740993",
    });
  });

  it("lists every reference in order, through division and functions", () => {
    const parsed = parseExpr("coalesce(a, b) / max(c, a) - 2", "formula");
    if (!parsed.ok) throw new Error("parse");
    const node = formulaExpression(parsed.expr, ref) as MeasureExpression;
    expect(expressionRefs(node).map((r) => r.metric)).toEqual(["a", "b", "c", "a"]);
  });
});

describe("planning formula metrics", () => {
  const metrics = {
    ...METRICS,
    net: {
      label: "Net",
      type: "formula",
      expr: "revenue - orders * 2",
      format: { type: "number" },
      better: "up",
    },
    per: {
      label: "Per",
      type: "formula",
      expr: "net / avg_order_value",
      format: { type: "number" },
      better: "up",
    },
    flat: {
      label: "Flat",
      type: "formula",
      expr: "1000",
      format: { type: "number" },
      better: "up",
    },
  };
  const planOf = (blocks: unknown[], extra: Record<string, unknown> = metrics) =>
    planDashboard(projectFrom({ metrics: extra, dashboards: { d: { title: "D", blocks } } }), "d");

  it("reads a formula's metrics in one query per source and combines them in the plan", () => {
    const { plan, diagnostics } = planOf([
      { type: "kpi", id: "k", metric: "per", compare: "none" },
    ]);
    expect(diagnostics.filter((d) => d.code === "HM4023")).toEqual([]);
    const node = plan?.blocks[0]?.measures.per as MeasureExpression;
    expect(node.op).toBe("divide");
    expect([...new Set(expressionRefs(node).map((r) => r.metric))].sort()).toEqual([
      "orders",
      "revenue",
    ]);
    expect(new Set(expressionRefs(node).map((r) => r.queryId)).size).toBe(1);
    expect(plan?.queries).toHaveLength(1);
  });

  it("plans a formula with no metric as its number and no query", () => {
    const { plan } = planOf([{ type: "kpi", id: "k", metric: "flat", compare: "none" }]);
    expect(plan?.blocks[0]?.measures.flat).toEqual({ op: "number", value: 1000 });
    expect(plan?.queries).toEqual([]);
  });

  it("still leaves out a formula whose metric the planner does not evaluate, naming that primitive", () => {
    const { diagnostics, plan } = planOf(
      [
        { type: "kpi", id: "k", metric: "bad", compare: "none" },
        { type: "kpi", id: "ok", metric: "net", compare: "none" },
      ],
      {
        ...metrics,
        bad: {
          label: "Bad",
          type: "formula",
          expr: "revenue - kept",
          format: { type: "number" },
          better: "up",
        },
        kept: {
          label: "Kept",
          type: "per_entity",
          of: "revenue",
          key: "customer_id",
          prior: { months: 12 },
          format: { type: "number" },
          better: "up",
        },
      },
    );
    const left = diagnostics.filter((d) => d.code === "HM4023");
    expect(left.map((d) => d.pointer)).toEqual(["/blocks/0"]);
    expect(left[0]?.message).toContain("per_entity metrics");
    expect(plan?.blocks.map((b) => b.blockId)).toEqual(["ok"]);
  });
});
