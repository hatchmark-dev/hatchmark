import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import type { SpecFile } from "./project.js";

/**
 * The order of two decimal numerals, such as a number's text and a DECIMAL's exact text, by their
 * exact values: negative, zero or positive. Undefined when either is not a numeral.
 */
export function compareNumerals(a: string, b: string): number | undefined {
  const parse = (text: string) => {
    const parts = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(text);
    if (parts === null) return undefined;
    const [, sign = "", whole = "", fraction = "", exponent = "0"] = parts;
    return {
      digits: BigInt(`${sign}${whole}${fraction}`),
      exponent: Number(exponent) - fraction.length,
    };
  };
  const x = parse(a);
  const y = parse(b);
  if (x === undefined || y === undefined) return undefined;
  const low = Math.min(x.exponent, y.exponent);
  const left = x.digits * 10n ** BigInt(x.exponent - low);
  const right = y.digits * 10n ** BigInt(y.exponent - low);
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The digits a decimal numeral has after the point once trailing zeros are dropped: 0 for 3.0,
 * 7 for 1e-7. Undefined when it is not a numeral.
 */
export function fractionDigits(text: string): number | undefined {
  const parts = /^-?(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(text);
  if (parts === null) return undefined;
  const [, whole = "", fraction = "", exponent = "0"] = parts;
  const zeros = `${whole}${fraction}`.length - `${whole}${fraction}`.replace(/0+$/, "").length;
  return Math.max(0, fraction.length - Number(exponent) - zeros);
}

/** Whether a DuckDB type holds numbers exactly, digit for digit: an integer or a DECIMAL. */
export function exactNumberType(type: string | undefined): boolean {
  return type !== undefined && /^(DECIMAL|U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?$)/.test(type);
}

const INTEGER_BITS: Record<string, number> = { TINY: 8, SMALL: 16, "": 32, BIG: 64, HUGE: 128 };

/**
 * Whether a column of an integer or DECIMAL type can hold the value a numeral spells exactly,
 * without rounding it to the type's scale or overflowing its range: 2.55 fits DECIMAL(4,2) but
 * not DECIMAL(4,1), and 99999 fits neither.
 */
export function holdsExactly(type: string, text: string): boolean {
  const digits = fractionDigits(text);
  if (digits === undefined) return false;
  const decimal = /^DECIMAL\((\d+),\s*(\d+)\)$/.exec(type);
  if (decimal !== null) {
    const [, precision = "18", scale = "3"] = decimal;
    if (digits > Number(scale)) return false;
    const limit = `1e${Number(precision) - Number(scale)}`;
    return (compareNumerals(text, limit) ?? 1) < 0 && (compareNumerals(`-${limit}`, text) ?? 1) < 0;
  }
  const integer = /^(U?)(TINY|SMALL|BIG|HUGE)?INT(EGER)?$/.exec(type);
  if (integer === null || digits > 0) return false;
  const bits = INTEGER_BITS[integer[2] ?? ""] ?? 32;
  const [low, high] =
    integer[1] === "U"
      ? [0n, 2n ** BigInt(bits) - 1n]
      : [-(2n ** BigInt(bits - 1)), 2n ** BigInt(bits - 1) - 1n];
  return (
    (compareNumerals(low.toString(), text) ?? 1) <= 0 &&
    (compareNumerals(text, high.toString()) ?? 1) <= 0
  );
}

/**
 * HM4098 for the first number in the default or the options of the select filter at index that
 * reads as another value than written: on a column that holds text, a number whose text differs
 * from the text it reads as, such as 1.0 read as "1" (a warning for an option); on a column that
 * holds exact numbers, one with more digits than a number keeps, such as 1.000000000000000001
 * read as 1.
 */
export function misreadNumber(
  file: SpecFile<"dashboard">,
  index: number,
  filter: { id: string; column: string },
  holds: "text" | "exact",
): Diagnostic | undefined {
  for (const [field, noun] of [
    ["default", "default"],
    ["options", "option"],
  ] as const) {
    const pointer = `/filters/${index}/${field}`;
    const found = file.document.locate(pointer);
    if (!found?.exact) continue;
    const written =
      found.node.kind === "array"
        ? found.node.items.map((node, k) => ({ node, at: `${pointer}/${k}` }))
        : [{ node: found.node, at: pointer }];
    for (const { node, at } of written) {
      if (node.kind !== "number") continue;
      const text = file.document.text.slice(node.start, node.end);
      const read = String(node.value);
      if (holds === "text" ? text === read : (compareNumerals(text, read) ?? 0) === 0) continue;
      return {
        code: "HM4098",
        severity: holds === "text" && field === "options" ? "warning" : "error",
        message:
          holds === "text"
            ? `${noun} ${text} of filter "${filter.id}" reads as "${read}" on text column "${filter.column}"`
            : `${noun} ${text} of filter "${filter.id}" reads as ${read} on column "${filter.column}", which holds every digit`,
        file: file.file,
        pointer: at,
        ...file.document.locationOf(at),
        help: `quote it to keep it as written, such as ${field === "default" ? `default: "${text}"` : `"${text}"`}`,
        docs: docsCommand("HM4098"),
      };
    }
  }
  return undefined;
}
