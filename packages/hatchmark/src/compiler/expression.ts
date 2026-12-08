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
  source = "",
): MeasureExpression | undefined {
  const all = (exprs: Expr[]): MeasureExpression[] | undefined => {
    const out = exprs.map((e) => formulaExpression(e, operand, source));
    return out.every((e) => e !== undefined) ? (out as MeasureExpression[]) : undefined;
  };
  switch (expr.kind) {
    case "number": {
      const text = source.slice(expr.start, expr.end);
      const written = decimalText(text);
      const held = decimal(expr.value);
      const same = written === undefined || (held !== undefined && compare(written, held) === 0);
      return { op: "number", value: expr.value, ...(same ? {} : { text }) };
    }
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

/** A decimal as its unscaled integer (value × 10^scale) and its scale. */
export type Decimal = { unscaled: bigint; scale: number };
type Exact = Decimal | number | null;

function decimal(value: number): Decimal | undefined {
  const parts = /^-?\d+(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (parts === null) return undefined;
  const scale = Math.max(0, (parts[1]?.length ?? 0) - Number(parts[2] ?? 0));
  const unscaled = numberUnscaled(value, scale);
  return unscaled === undefined ? undefined : { unscaled, scale };
}

function decimalText(text: string): Decimal | undefined {
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (parts === null) return undefined;
  const fraction = parts[2] ?? "";
  return { unscaled: BigInt(`${parts[1]}${fraction}`), scale: fraction.length };
}

const exactOf = (value: number | null | Decimal): Exact =>
  value === null || typeof value === "object" ? value : (decimal(value) ?? value);

const numberOf = (value: Exact): number | null =>
  value === null || typeof value === "number" ? value : decimalNumber(value.unscaled, value.scale);

function aligned(x: Decimal, y: Decimal): [bigint, bigint, number] {
  const scale = Math.max(x.scale, y.scale);
  return [
    x.unscaled * 10n ** BigInt(scale - x.scale),
    y.unscaled * 10n ** BigInt(scale - y.scale),
    scale,
  ];
}

function compare(x: Decimal | number, y: Decimal | number): number {
  if (typeof x === "number" || typeof y === "number") {
    const a = numberOf(x) as number;
    const b = numberOf(y) as number;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const [a, b] = aligned(x, y);
  return a < b ? -1 : a > b ? 1 : 0;
}

function combine(op: MeasureExpression["op"], values: (Decimal | number)[]): Exact {
  const [x, y] = values as [Decimal | number, Decimal | number];
  switch (op) {
    case "divide": {
      const b = numberOf(y) as number;
      return b === 0 ? null : (numberOf(x) as number) / b;
    }
    case "add":
    case "subtract":
    case "multiply": {
      if (typeof x === "number" || typeof y === "number") {
        const a = numberOf(x) as number;
        const b = numberOf(y) as number;
        return op === "add" ? a + b : op === "subtract" ? a - b : a * b;
      }
      if (op === "multiply") return { unscaled: x.unscaled * y.unscaled, scale: x.scale + y.scale };
      const [a, b, scale] = aligned(x, y);
      return { unscaled: op === "add" ? a + b : a - b, scale };
    }
    case "negate":
      return typeof x === "number" ? (x === 0 ? 0 : -x) : { ...x, unscaled: -x.unscaled };
    case "abs":
      return typeof x === "number"
        ? Math.abs(x)
        : { ...x, unscaled: x.unscaled < 0n ? -x.unscaled : x.unscaled };
    case "min":
      return values.reduce((m, v) => (compare(v, m) < 0 ? v : m));
    case "max":
      return values.reduce((m, v) => (compare(v, m) > 0 ? v : m));
    default:
      return null;
  }
}

function exact(expression: MeasureExpression, leaf: (ref: Ref) => Value | Decimal): Exact {
  if (expression.op === "ref") return exactOf(leaf(expression));
  if (expression.op === "number") {
    const written = expression.text === undefined ? undefined : decimalText(expression.text);
    return written ?? exactOf(expression.value);
  }
  const values = operands(expression).map((e) => exact(e, leaf));
  if (expression.op === "coalesce") return values.find((v) => v !== null) ?? null;
  if (values.some((v) => v === null)) return null;
  return combine(expression.op, values as (Decimal | number)[]);
}

/**
 * The value of an expression from the values of the measures it references. Operands are combined
 * after aggregation; any null operand gives null, a division by zero gives null, and coalesce
 * gives its first non-null argument. min and max are null when any argument is. +, -, * and the
 * choosing functions work exactly on decimals, as SQL does for DECIMAL operands: a measure's exact
 * decimal when leaf gives one, else the decimal its number spells. The result is rounded to the
 * nearest number once; a division leaves decimals.
 */
export function evaluateExpression(
  expression: MeasureExpression,
  leaf: (ref: Ref) => Value | Decimal,
): Value {
  return numberOf(exact(expression, leaf));
}
