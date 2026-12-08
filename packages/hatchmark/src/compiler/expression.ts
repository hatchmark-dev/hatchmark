import type { Expr } from "../spec/index.js";
import { decimalNumber, numberUnscaled } from "./decimal.js";
import type { FormulaOp, MeasureExpression } from "./plan.js";

type Value = number | null;
type Ref = Extract<MeasureExpression, { op: "ref" }>;

/** The expressions a node combines; none for a reference or a number. */
export function operands(expression: MeasureExpression): MeasureExpression[] {
  switch (expression.op) {
    case "ref":
    case "number":
      return [];
    case "divide":
      return [expression.numerator, expression.denominator];
    default:
      return expression.args;
  }
}

/** Every reference to a query's measure, in order of appearance. */
export function expressionRefs(expression: MeasureExpression): Ref[] {
  return expression.op === "ref" ? [expression] : operands(expression).flatMap(expressionRefs);
}

const UNARY: Record<string, FormulaOp> = { "-": "negate" };
const BINARY: Record<string, FormulaOp> = { "+": "add", "-": "subtract", "*": "multiply" };
const CALLS: Record<string, FormulaOp> = {
  abs: "abs",
  coalesce: "coalesce",
  min: "min",
  max: "max",
};

/**
 * A formula metric's expression as a plan node, each metric it names given by operand. Undefined
 * for an expression outside the formula grammar, which check reports.
 */
export function formulaExpression(
  expr: Expr,
  operand: (name: string) => MeasureExpression | undefined,
): MeasureExpression | undefined {
  const all = (exprs: Expr[]): MeasureExpression[] | undefined => {
    const out = exprs.map((e) => formulaExpression(e, operand));
    return out.every((e) => e !== undefined) ? (out as MeasureExpression[]) : undefined;
  };
  switch (expr.kind) {
    case "number":
      return { op: "number", value: expr.value };
    case "ref":
      return operand(expr.name);
    case "unary": {
      const op = UNARY[expr.op];
      const args = all([expr.arg]);
      return op === undefined || args === undefined ? undefined : { op, args };
    }
    case "binary": {
      const args = all([expr.left, expr.right]);
      if (args === undefined) return undefined;
      const [numerator, denominator] = args as [MeasureExpression, MeasureExpression];
      if (expr.op === "/") return { op: "divide", numerator, denominator };
      const op = BINARY[expr.op];
      return op === undefined ? undefined : { op, args };
    }
    case "call": {
      const op = Object.hasOwn(CALLS, expr.fn) ? CALLS[expr.fn] : undefined;
      const args = all(expr.args);
      return op === undefined || args === undefined ? undefined : { op, args };
    }
    default:
      return undefined;
  }
}

function decimal(value: number): { unscaled: bigint; scale: number } | undefined {
  const parts = /^-?\d+(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (parts === null) return undefined;
  const scale = Math.max(0, (parts[1]?.length ?? 0) - Number(parts[2] ?? 0));
  const unscaled = numberUnscaled(value, scale);
  return unscaled === undefined ? undefined : { unscaled, scale };
}

/**
 * a + b, a - b or a × b on the decimals the two numbers spell, rounded once to the nearest number:
 * what SQL gives for DECIMAL operands, and 0.3 rather than 0.30000000000000004 for 0.1 + 0.2.
 */
function exact(op: "add" | "subtract" | "multiply", a: number, b: number): number {
  const x = decimal(a);
  const y = decimal(b);
  if (x === undefined || y === undefined) {
    return op === "add" ? a + b : op === "subtract" ? a - b : a * b;
  }
  if (op === "multiply") return decimalNumber(x.unscaled * y.unscaled, x.scale + y.scale);
  const scale = Math.max(x.scale, y.scale);
  const left = x.unscaled * 10n ** BigInt(scale - x.scale);
  const right = y.unscaled * 10n ** BigInt(scale - y.scale);
  return decimalNumber(op === "add" ? left + right : left - right, scale);
}

/**
 * The value of an expression from the values of the measures it references. Operands are combined
 * after aggregation; any null operand gives null, a division by zero gives null, and coalesce
 * gives its first non-null argument. min and max are null when any argument is.
 */
export function evaluateExpression(
  expression: MeasureExpression,
  leaf: (ref: Ref) => Value,
): Value {
  if (expression.op === "ref") return leaf(expression);
  if (expression.op === "number") return expression.value;
  const values = operands(expression).map((e) => evaluateExpression(e, leaf));
  if (expression.op === "coalesce") return values.find((v) => v !== null) ?? null;
  if (values.some((v) => v === null)) return null;
  const [a, b] = values as [number, number];
  switch (expression.op) {
    case "divide":
      return b === 0 ? null : a / b;
    case "add":
    case "subtract":
    case "multiply":
      return exact(expression.op, a, b);
    case "negate":
      return a === 0 ? 0 : -a;
    case "abs":
      return Math.abs(a);
    case "min":
      return Math.min(...(values as number[]));
    case "max":
      return Math.max(...(values as number[]));
  }
}
