const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\u{10FFFF}]/u;

/**
 * Why a sql metric's text is not one self-contained expression, or undefined when it is. Its
 * quotes, comments and parentheses must all close, with no ; outside them, so that inlined as
 * (text) it can end neither the expression nor the statement around it.
 */
export function sqlExpressionProblem(text: string): string | undefined {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const pair = text.slice(i, i + 2);
    if (ch === "'" || ch === '"') {
      const escapes =
        ch === "'" && /[eE]/.test(text[i - 1] ?? "") && !IDENTIFIER_CHAR.test(text[i - 2] ?? "");
      let end = i + 1;
      while (end < text.length && (text[end] !== ch || text[end + 1] === ch)) {
        end += (escapes && text[end] === "\\") || text[end] === ch ? 2 : 1;
      }
      if (end >= text.length) {
        return ch === "'" ? "a string literal is not closed" : "a quoted name is not closed";
      }
      i = end + 1;
      continue;
    }
    if (pair === "--") {
      const end = text.slice(i).search(/[\r\n]/);
      if (end < 0) {
        return "a -- comment on its last line would hide the rest of the query; end the text with a new line or use /* */";
      }
      i += end + 1;
      continue;
    }
    if (pair === "/*") {
      let nested = 1;
      i += 2;
      while (i < text.length && nested > 0) {
        const at = text.slice(i, i + 2);
        if (at === "/*" || at === "*/") {
          nested += at === "/*" ? 1 : -1;
          i += 2;
        } else {
          i++;
        }
      }
      if (nested > 0) return "a /* comment is not closed";
      continue;
    }
    const dollar =
      ch === "$" && !IDENTIFIER_CHAR.test(text[i - 1] ?? "")
        ? /^\$(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_\u0080-\u{10FFFF}]*)?\$/u.exec(
            text.slice(i),
          )?.[0]
        : undefined;
    if (dollar !== undefined) {
      const end = text.indexOf(dollar, i + dollar.length);
      if (end < 0) return `a ${dollar} string is not closed`;
      i = end + dollar.length;
      continue;
    }
    if (ch === ";") return "a ; would end the statement";
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) return "a ) closes a parenthesis the metric did not open";
    i++;
  }
  return depth > 0 ? "a ( is not closed" : undefined;
}
