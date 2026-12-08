import { writeParam } from "./query.js";
import { groupRepeats, sortRows } from "./table.js";
import { tablePages } from "./table-pages.js";

export interface TableView {
  sorted: (sort: Sorted) => void;
  searching: () => boolean;
}

export interface Sorted {
  column: number;
  order: "asc" | "desc";
  numeric: boolean;
}

interface SavedView {
  rows: string;
  page: number;
  sort?: Sorted;
}

const SEARCH = "search.";
const savedViews = new Map<string, SavedView>();

const fold = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();

const searchText = new WeakMap<HTMLTableRowElement, string>();

function textOf(row: HTMLTableRowElement): string {
  let text = searchText.get(row);
  if (text === undefined) {
    text = fold(
      [...row.cells]
        .filter((cell) => cell.classList.contains("hm-key") && !cell.classList.contains("hm-other"))
        .map((cell) => cell.querySelector("span:not(.hm-m)")?.textContent ?? "")
        .join("\n"),
    );
    searchText.set(row, text);
  }
  return text;
}

const isLeaf = (row: HTMLTableRowElement) => row.dataset.hmKind !== "subtotal";

function rowsKey(rows: HTMLTableRowElement[]): string {
  return rows
    .filter(isLeaf)
    .map((row) =>
      [...row.cells]
        .filter((cell) => cell.classList.contains("hm-key"))
        .map((cell) => cell.getAttribute("data-v") ?? "")
        .join("\u001f"),
    )
    .sort()
    .join("\u001e");
}

function inUrl(card: HTMLElement): boolean {
  return card.getRootNode() === document;
}

export function tableView(
  card: HTMLElement,
  table: HTMLTableElement,
  live: HTMLElement,
  signal: AbortSignal,
  resized: () => void,
): TableView {
  const body = table.tBodies[0];
  const search = card.querySelector<HTMLInputElement>("input[data-hm-search]");
  const pager = card.querySelector<HTMLElement>(".hm-pager");
  const found = card.querySelector<HTMLElement>("[data-hm-found]");
  const wrap = table.closest<HTMLElement>(".hm-table-wrap");
  const id =
    search?.dataset.hmSearch ??
    card.querySelector<HTMLElement>("[data-hm-csv]")?.dataset.hmCsv ??
    "";
  const perPage = Number(pager?.dataset.hmPer) || Number.POSITIVE_INFINITY;
  const locale = pager?.dataset.hmLocale || document.documentElement.lang || "en-US";
  const number = new Intl.NumberFormat(locale);
  const at = pager?.querySelector<HTMLElement>(".hm-pager-at");
  const steps = [...(pager?.querySelectorAll<HTMLButtonElement>("button[data-hm-step]") ?? [])];
  let query = "";
  let page = 0;
  let sort: Sorted | undefined;
  let pageCount = 1;
  if (!body) return { sorted: () => {}, searching: () => false };
  const rows = () => [...body.rows];
  const key = rowsKey(rows());
  const save = () => {
    if (id !== "") savedViews.set(id, { rows: key, page, ...(sort ? { sort } : {}) });
  };
  const apply = (announce: string | undefined) => {
    const list = rows();
    const needle = fold(query.trim());
    const named: boolean[] = [];
    const stack: boolean[] = [];
    const keep = list.map((row, index) => {
      const self = needle === "" || textOf(row).includes(needle);
      if (row.dataset.hmKind === "subtotal") {
        stack.length = Math.min(stack.length, Math.max(0, (Number(row.dataset.hmLevel) || 1) - 1));
        stack.push(self);
        named[index] = self;
        return false;
      }
      return self || stack.some(Boolean);
    });
    const pages = tablePages(
      list.map((row) => ({
        kind:
          row.dataset.hmKind === "subtotal"
            ? "subtotal"
            : row.dataset.hmKind === "other"
              ? "other"
              : "row",
        level: Number(row.dataset.hmLevel) || 1,
      })),
      perPage,
      (index) => keep[index] === true,
    );
    pageCount = pages.length;
    page = Math.max(0, Math.min(page, pageCount - 1));
    const listed = new Set(pages.flat());
    const shown = new Set(pages[page]);
    list.forEach((row, index) => {
      row.toggleAttribute("data-hm-miss", !listed.has(index));
      row.toggleAttribute("data-hm-off", listed.has(index) && !shown.has(index));
    });
    groupRepeats(table);
    const leaves = list.filter(isLeaf).length;
    const matched = keep.filter(Boolean).length;
    if (pager && at) {
      pager.hidden = pageCount <= 1;
      const onPage = (pages[page] ?? []).filter(
        (index) => list[index] && isLeaf(list[index]),
      ).length;
      const first = Math.min(page * perPage, matched) + (onPage > 0 ? 1 : 0);
      at.textContent =
        matched === 0
          ? "No rows"
          : `${number.format(first)}\u2013${number.format(first + onPage - 1)} of ${number.format(matched)} ${matched === 1 ? "row" : "rows"}`;
      const [prev, next] = steps;
      if (prev) prev.disabled = page === 0;
      if (next) next.disabled = page >= pageCount - 1;
    }
    if (found) {
      found.hidden = needle === "";
      found.textContent =
        matched === 0
          ? `No rows match “${query.trim()}”.`
          : `${number.format(matched)} of ${number.format(leaves)} rows match${table.tFoot ? `. The total covers all ${number.format(leaves)}` : ""}.`;
    }
    if (announce !== undefined) live.textContent = announce;
    save();
    resized();
  };
  const toTop = () => {
    if (!wrap) return;
    wrap.scrollTop = 0;
    const top = card.getBoundingClientRect().top;
    if (top < 0) card.scrollIntoView({ block: "start" });
  };
  const saved = id === "" ? undefined : savedViews.get(id);
  if (saved?.rows === key) {
    page = saved.page;
    if (saved.sort) {
      const th = table.tHead?.rows[0]?.cells[saved.sort.column];
      if (th) {
        sortRows(table, saved.sort.column, saved.sort.order, saved.sort.numeric);
        for (const other of table.tHead?.rows[0]?.cells ?? [])
          other.setAttribute("aria-sort", "none");
        th.setAttribute("aria-sort", saved.sort.order === "asc" ? "ascending" : "descending");
        sort = saved.sort;
      }
    }
  }
  if (search) {
    const fromUrl = inUrl(card) ? new URL(location.href).searchParams.get(`${SEARCH}${id}`) : null;
    query = fromUrl ?? "";
    search.value = query;
    search.hidden = false;
    search.addEventListener(
      "input",
      () => {
        query = search.value;
        page = 0;
        if (inUrl(card)) writeParam(`${SEARCH}${id}`, query.trim() === "" ? undefined : query);
        apply(undefined);
        live.textContent = found?.hidden === false ? (found.textContent ?? "") : "";
      },
      { signal },
    );
  }
  for (const step of steps)
    step.addEventListener(
      "click",
      () => {
        page += Number(step.dataset.hmStep) || 0;
        apply(undefined);
        if (at) live.textContent = `Page ${page + 1} of ${pageCount}, ${at.textContent ?? ""}`;
        if (step.disabled)
          (steps.find((other) => !other.disabled) ?? wrap)?.focus({ preventScroll: true });
        toTop();
      },
      { signal },
    );
  apply(undefined);
  return {
    sorted: (next) => {
      sort = next;
      page = 0;
      apply(undefined);
    },
    searching: () => query.trim() !== "",
  };
}
