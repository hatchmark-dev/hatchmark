/**
 * The exact value of a numeral as an integer count of 10^-scale units, worked out with BigInt
 * arithmetic apart from the code under test, or undefined when it is not a plain or exponent
 * numeral or when the column scale cannot hold it without rounding. On an integer column, a
 * hexadecimal or binary literal reads as BigInt reads it.
 */
export function units(text: string, scale: number, integer = false): bigint | undefined {
  if (integer && /^\s*0[xXbB]/.test(text)) {
    try {
      return BigInt(text.trim().replaceAll("_", ""));
    } catch {
      return undefined;
    }
  }
  const match = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(
    text.replaceAll("_", ""),
  );
  if (match === null) return undefined;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  if (whole === "" && fraction === "") return undefined;
  const mantissa = BigInt(`${whole}${fraction}` || "0");
  if (mantissa === 0n) return 0n;
  const shift = BigInt(exponent) - BigInt(fraction.length) + BigInt(scale);
  if (shift > 4000n) return undefined;
  let value: bigint;
  if (shift >= 0n) value = mantissa * 10n ** shift;
  else {
    if (-shift > 4000n) return undefined;
    const unit = 10n ** -shift;
    if (mantissa % unit !== 0n) return undefined;
    value = mantissa / unit;
  }
  return sign === "-" ? -value : value;
}

/** Plain decimal text of a count of 10^-scale units, such as 25 at scale 1 as "2.5". */
export function plain(value: bigint, scale: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${text}` : text;
}
