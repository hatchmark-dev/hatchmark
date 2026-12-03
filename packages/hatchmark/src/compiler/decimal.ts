/**
 * The exact text of a DECIMAL given as its unscaled integer (value × 10^scale) and its scale, with
 * every digit of the scale, as DuckDB casts it to VARCHAR: 1.500 for DECIMAL(4,3).
 */
export function decimalText(unscaled: bigint, scale: number): string {
  const negative = unscaled < 0n;
  const digits = (negative ? -unscaled : unscaled).toString().padStart(scale + 1, "0");
  const point = digits.length - scale;
  return `${negative ? "-" : ""}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ""}`;
}

/** The nearest number to a DECIMAL given as its unscaled integer (value × 10^scale) and its scale. */
export function decimalNumber(unscaled: bigint, scale: number): number {
  return Number(decimalText(unscaled, scale));
}

/**
 * The unscaled integer (value × 10^scale) that a number's shortest decimal text spells, or
 * undefined when that text has more digits after the point than the scale.
 */
export function numberUnscaled(value: number, scale: number): bigint | undefined {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (parts === null) return undefined;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = parts;
  const shift = scale - fraction.length + Number(exponent);
  if (shift < 0) return undefined;
  return BigInt(`${sign}${whole}${fraction}`) * 10n ** BigInt(shift);
}

/**
 * The sum of finite numbers rounded once to the nearest number, whatever their order, as an exact
 * fsum gives it: each number is an integer times a power of two, so they add up as integers.
 */
export function floatSum(values: readonly number[]): number {
  if (values.some((v) => !Number.isFinite(v))) return values.reduce((sum, v) => sum + v, 0);
  const view = new DataView(new ArrayBuffer(8));
  const parts = values.map((value) => {
    view.setFloat64(0, value);
    const high = view.getUint32(0);
    const biased = (high >>> 20) & 0x7ff;
    const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(view.getUint32(4));
    const mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
    return {
      mantissa: high >>> 31 === 1 ? -mantissa : mantissa,
      exponent: biased === 0 ? -1074 : biased - 1075,
    };
  });
  const terms = parts.filter((p) => p.mantissa !== 0n);
  if (terms.length === 0) return 0;
  const lowest = Math.min(...terms.map((p) => p.exponent));
  const total = terms.reduce((sum, p) => sum + (p.mantissa << BigInt(p.exponent - lowest)), 0n);
  const magnitude = total < 0n ? -total : total;
  const size = magnitude.toString(2).length;
  if (size <= 55) return Number(total) * 2 ** lowest;
  const shift = BigInt(size - 55);
  const kept = (magnitude >> shift) | ((magnitude & ((1n << shift) - 1n)) === 0n ? 0n : 1n);
  return (total < 0n ? -1 : 1) * Number(kept) * 2 ** (lowest + Number(shift));
}

/**
 * A DECIMAL cell's unscaled integer: its text when one was sent (QueryResult.scaled), else the
 * one its number spells, which is exact whenever no text was needed. Null for a null cell.
 */
export function cellUnscaled(
  value: number | null,
  text: string | null | undefined,
  scale: number,
): bigint | null {
  if (typeof text === "string") return BigInt(text);
  return value === null ? null : (numberUnscaled(value, scale) ?? null);
}
