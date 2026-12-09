export interface PagedRow {
  kind: "row" | "other" | "subtotal";
  level: number;
}

/**
 * Splits table rows, in display order, into pages of perPage rows. Subtotal rows don't count: each
 * page holds the subtotal rows of the groups its rows belong to, so a group that continues onto the
 * next page repeats its subtotal at the top. Rows for which shown returns false are left out and
 * take no place. Returns each page's row indices in display order; no rows give one empty page.
 */
export function tablePages(
  rows: readonly PagedRow[],
  perPage: number,
  shown: (index: number) => boolean = () => true,
): number[][] {
  const pages: number[][] = [];
  const stack: number[] = [];
  let count = 0;
  rows.forEach((row, index) => {
    if (row.kind === "subtotal") {
      stack.length = Math.min(stack.length, Math.max(0, row.level - 1));
      stack.push(index);
      return;
    }
    if (!shown(index)) return;
    const at = Math.floor(count / perPage);
    count += 1;
    const page = pages[at] ?? [];
    pages[at] = page;
    for (const parent of stack) if (!page.includes(parent)) page.push(parent);
    page.push(index);
  });
  return pages.length === 0 ? [[]] : pages.map((page) => page.sort((a, b) => a - b));
}
