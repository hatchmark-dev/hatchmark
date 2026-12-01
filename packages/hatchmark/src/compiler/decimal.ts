/** The nearest number to a DECIMAL given as its unscaled integer (value × 10^scale) and its scale. */
export function decimalNumber(unscaled: bigint, scale: number): number {
  const negative = unscaled < 0n;
  const digits = (negative ? -unscaled : unscaled).toString().padStart(scale + 1, "0");
  const point = digits.length - scale;
  return Number(
    `${negative ? "-" : ""}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ""}`,
  );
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
