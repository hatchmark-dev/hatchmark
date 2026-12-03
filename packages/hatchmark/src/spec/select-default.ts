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

/** Whether a DuckDB type holds numbers exactly, digit for digit: an integer or a DECIMAL. */
export function exactNumberType(type: string | undefined): boolean {
  return type !== undefined && /^(DECIMAL|U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?$)/.test(type);
}

/**
 * Whether an integer or DECIMAL column holds the value of a numeral DuckDB reads as a number
 * without rounding it: its digits after the point, once the exponent moves the point and
 * trailing zeros are dropped, fit the column's scale (none for an integer), and its digits before
 * the point fit a DECIMAL's precision less its scale. 2.55 fits DECIMAL(4,2) but not
 * DECIMAL(4,1), 99999 fits neither, and 1e-38 fits no integer or DECIMAL. A spelling that is no
 * plain or exponent numeral is not shown to fit, apart from a hexadecimal or binary literal such
 * as 0x10 or 0b10000 on an integer type, which has no fraction. An integer type's range, and
 * which literals it reads, are left to DuckDB's cast.
 */
export function representable(type: string, text: string): boolean {
  const decimal = /^DECIMAL\((\d+),\s*(\d+)\)$/.exec(type);
  if (decimal === null && /^\s*0[xb][\da-f_]+\s*$/i.test(text)) return true;
  const parts = /^\s*[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?\s*$/i.exec(text.replaceAll("_", ""));
  if (parts === null) return false;
  const [, whole = "", fraction = "", exponent = "0"] = parts;
  if (whole === "" && fraction === "") return false;
  const all = `${whole}${fraction}`;
  const significant = all.replace(/^0+/, "");
  const digits = significant.replace(/0+$/, "");
  if (digits === "") return true;
  const point = whole.length + Number(exponent) - (all.length - significant.length);
  const scale = Number(decimal?.[2] ?? 0);
  if (digits.length - point > scale) return false;
  return decimal === null || point <= Number(decimal[1]) - scale;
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
