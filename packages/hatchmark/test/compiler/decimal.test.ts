import { describe, expect, it } from "vitest";
import {
  cellUnscaled,
  decimalNumber,
  floatSum,
  numberUnscaled,
} from "../../src/compiler/decimal.js";
import { keyedResult } from "../../src/compiler/period-data.js";
import type { PlannedQuery } from "../../src/compiler/plan.js";

describe("numberUnscaled", () => {
  it.each([
    [0.0001, 4, 1n],
    [-0.0001, 4, -1n],
    [1e-7, 9, 100n],
    [1.5e21, 0, 1500000000000000000000n],
    [-1.25e-5, 7, -125n],
    [123456789012.1234, 4, 1234567890121234n],
    [10.1, 2, 1010n],
    [0, 2, 0n],
  ])("reads %d at scale %d as %s", (value, scale, unscaled) => {
    expect(numberUnscaled(value, scale)).toBe(unscaled);
  });

  it.each([
    [0.1, 0],
    [1e-7, 6],
    [10.123, 2],
  ])("finds no unscaled integer for %d at scale %d", (value, scale) => {
    expect(numberUnscaled(value, scale)).toBeUndefined();
  });

  it("spells every DECIMAL of at most 15 significant digits exactly", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 48271) % 2147483647;
      return seed;
    };
    for (let n = 0; n < 20000; n++) {
      const digits = 1 + (next() % 15);
      let text = String(1 + (next() % 9));
      while (text.length < digits) text += String(next() % 10);
      const scale = next() % 19;
      const unscaled = BigInt(text) * (next() % 2 === 0 ? 1n : -1n);
      expect(numberUnscaled(decimalNumber(unscaled, scale), scale)).toBe(unscaled);
    }
  });
});

describe("keyedResult", () => {
  it("marks a re-added sum as an exact DECIMAL with its unscaled text, since its number is rounded", () => {
    const query = {
      dimensions: [],
      groupingSets: [[]],
      measures: [{ components: [{ id: "amount", aggregate: "sum", reaggregate: "sum" }] }],
    } as unknown as PlannedQuery;
    const out = keyedResult(
      query,
      {
        columns: [{ name: "amount", type: "number" }],
        rows: [[9007199254740992], [1]],
        decimals: { amount: 0 },
        scaled: { amount: [null, null] },
        sets: [0],
        keys: {},
      },
      {},
    );
    expect(out.rows).toEqual([[9007199254740992]]);
    expect(out.decimals).toEqual({ amount: 0 });
    expect(out.scaled).toEqual({ amount: ["9007199254740993"] });
  });
});

describe("floatSum", () => {
  it("rounds the exact total once, whatever the order", () => {
    expect(floatSum([10000000000000002, 1, -10000000000000002, 0])).toBe(1);
    expect(floatSum([1, -10000000000000002, 10000000000000002])).toBe(1);
    expect(floatSum(Array(92).fill(-0.07))).toBe(-6.44);
    expect(floatSum([1e300, 1e-300, -1e300])).toBe(1e-300);
    expect(floatSum([0.1, 0.2])).toBe(0.1 + 0.2);
    expect(floatSum([])).toBe(0);
  });
});

describe("cellUnscaled", () => {
  it("prefers the sent text, reads the number otherwise, and keeps null cells null", () => {
    const big = 12345678901234567n;
    expect(cellUnscaled(decimalNumber(big, 4), big.toString(), 4)).toBe(big);
    expect(cellUnscaled(decimalNumber(big, 4), null, 4)).not.toBe(big);
    expect(cellUnscaled(30.3, null, 2)).toBe(3030n);
    expect(cellUnscaled(null, null, 2)).toBeNull();
  });
});
