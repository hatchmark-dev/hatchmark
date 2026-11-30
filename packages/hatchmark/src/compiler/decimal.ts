/** The nearest number to a DECIMAL given as its unscaled integer (value × 10^scale) and its scale. */
export function decimalNumber(unscaled: bigint, scale: number): number {
  const negative = unscaled < 0n;
  const digits = (negative ? -unscaled : unscaled).toString().padStart(scale + 1, "0");
  const point = digits.length - scale;
  return Number(
    `${negative ? "-" : ""}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ""}`,
  );
}
