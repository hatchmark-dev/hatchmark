const NAME = "[A-Za-z_][\\w.:-]*";
const ATTRIBUTE = new RegExp(`^\\s+${NAME}\\s*=\\s*(?:"[^"<]*"|'[^'<]*')`);
const START = new RegExp(`^<(${NAME})`);
const END = new RegExp(`^</(${NAME})\\s*>`);
const MISC = /^(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|\s+)/;
const DOCTYPE = /^<!DOCTYPE[^>[]*(?:\[[^\]]*\])?\s*>/i;
const CDATA = /^<!\[CDATA\[[\s\S]*?\]\]>/;
const TEXT = /^[^<]+/;
const ENTITY = /&(?!(?:[A-Za-z_][\w.-]*|#\d+|#x[\da-fA-F]+);)/;

/**
 * Why an SVG file cannot be drawn as a logo: "is not well-formed XML" or "does not have an <svg>
 * root element"; undefined when it is a well-formed document with one svg root. Reads the markup
 * only; nothing in it is fetched or run.
 */
export function svgProblem(source: string): string | undefined {
  let rest = source.replace(/^\uFEFF/, "");
  const open: string[] = [];
  let root: string | undefined;
  const malformed = "is not well-formed XML";
  while (rest.length > 0) {
    const misc = MISC.exec(rest) ?? (root === undefined ? DOCTYPE.exec(rest) : null);
    if (misc && open.length === 0) {
      rest = rest.slice(misc[0].length);
      continue;
    }
    if (open.length > 0) {
      const inner = MISC.exec(rest) ?? CDATA.exec(rest);
      if (inner) {
        rest = rest.slice(inner[0].length);
        continue;
      }
      const text = TEXT.exec(rest);
      if (text) {
        if (ENTITY.test(text[0])) return malformed;
        rest = rest.slice(text[0].length);
        continue;
      }
      const end = END.exec(rest);
      if (end) {
        if (open.pop() !== end[1]) return malformed;
        rest = rest.slice(end[0].length);
        continue;
      }
    }
    const start = START.exec(rest);
    if (!start || (open.length === 0 && root !== undefined)) return malformed;
    const name = start[1] as string;
    rest = rest.slice(start[0].length);
    for (let attribute = ATTRIBUTE.exec(rest); attribute; attribute = ATTRIBUTE.exec(rest)) {
      if (ENTITY.test(attribute[0])) return malformed;
      rest = rest.slice(attribute[0].length);
    }
    const close = /^\s*(\/?)>/.exec(rest);
    if (!close) return malformed;
    rest = rest.slice(close[0].length);
    if (open.length === 0) root = name;
    if (close[1] !== "/") open.push(name);
  }
  if (open.length > 0 || root === undefined) return malformed;
  return root === "svg" || root.endsWith(":svg")
    ? undefined
    : "does not have an <svg> root element";
}
