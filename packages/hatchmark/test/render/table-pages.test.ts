import { cssPaint, DEFAULT_THEME, renderTable } from "@hatchmark/render/index.js";
import { type PagedRow, tablePages } from "@hatchmark/render/interact/table-pages.js";
import { describe, expect, it } from "vitest";
import { dashboard } from "../../gallery/fixtures.js";
import { TABLE_PAGES, TABLE_PAGES_GROUPS } from "../../gallery/tables.js";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A random subtotal tree in display order: each subtotal row comes before its rows. */
function tree(next: () => number, depth: number): PagedRow[] {
  const rows: PagedRow[] = [];
  const grow = (level: number) => {
    const groups = 1 + Math.floor(next() * 4);
    for (let g = 0; g < groups; g++) {
      if (level <= depth) {
        rows.push({ kind: "subtotal", level });
        grow(level + 1);
      } else {
        const leaves = 1 + Math.floor(next() * 6);
        for (let i = 0; i < leaves; i++) rows.push({ kind: "row", level });
        if (next() < 0.3) rows.push({ kind: "other", level });
      }
    }
  };
  grow(1);
  return rows;
}

/** The subtotal rows above each row, found by walking back up the display order. */
function parents(rows: PagedRow[], index: number): number[] {
  const out: number[] = [];
  let level = Number.POSITIVE_INFINITY;
  for (let i = index - 1; i >= 0; i--) {
    const row = rows[i] as PagedRow;
    if (row.kind === "subtotal" && row.level < level) {
      out.unshift(i);
      level = row.level;
    }
  }
  return out;
}

describe("tablePages", () => {
  it("fills every page but the last with perPage rows, in order, with each row's subtotals", () => {
    const next = random(1838);
    for (let run = 0; run < 300; run++) {
      const rows = tree(next, Math.floor(next() * 3));
      const perPage = 1 + Math.floor(next() * 12);
      const keep = rows.map(() => next() < 0.7);
      const pages = tablePages(rows, perPage, (i) => keep[i] === true);
      const leaves = rows.flatMap((row, i) => (row.kind !== "subtotal" && keep[i] ? [i] : []));
      const own = pages.map((page) => page.filter((i) => rows[i]?.kind !== "subtotal"));
      expect(own.flat()).toEqual(leaves);
      own.forEach((page, p) => {
        if (p < own.length - 1) expect(page.length).toBe(perPage);
        else expect(page.length).toBeLessThanOrEqual(perPage);
      });
      pages.forEach((page, p) => {
        const wanted = new Set((own[p] ?? []).flatMap((i) => [...parents(rows, i), i]));
        expect(page).toEqual([...wanted].sort((a, b) => a - b));
      });
    }
  });

  it("gives one empty page when no row is shown", () => {
    expect(tablePages([{ kind: "subtotal", level: 1 }], 10)).toEqual([[]]);
    expect(tablePages([{ kind: "row", level: 1 }], 10, () => false)).toEqual([[]]);
  });
});

describe("a paged table in the page", () => {
  const ctx = (table: typeof TABLE_PAGES) => ({
    data: dashboard("pages", "Pages", [table]),
    theme: DEFAULT_THEME,
    paint: cssPaint,
  });

  it("hides the rows past the first page before the runtime runs, and says which rows show", () => {
    const html = renderTable(TABLE_PAGES, ctx(TABLE_PAGES));
    expect(html.match(/<tr[^>]*data-hm-off/g)?.length).toBe(35);
    expect(html).toContain('data-hm-per="15"');
    expect(html).toContain("1\u201315 of 50 rows");
    expect(html).toContain('data-hm-step="-1" aria-label="Previous page" disabled');
  });

  it("puts each group's subtotal on the first page with the group's first rows", () => {
    const html = renderTable(TABLE_PAGES_GROUPS, ctx(TABLE_PAGES_GROUPS));
    const rows = [...html.matchAll(/<tr([^>]*)>/g)]
      .map((m) => m[1] ?? "")
      .filter((a) => a.includes("data-hm-kind"));
    const first = rows.filter((a) => !a.includes("data-hm-off"));
    expect(first.filter((a) => !a.includes('data-hm-kind="subtotal"')).length).toBe(10);
    expect(first[0]).toContain('data-hm-kind="subtotal"');
  });

  it("draws no pages for a table that fits on one", () => {
    const one = { ...TABLE_PAGES, rowsPerPage: 50 };
    const html = renderTable(one, ctx(one));
    expect(html).not.toContain("hm-pager");
    expect(html).not.toContain("data-hm-off");
  });
});
