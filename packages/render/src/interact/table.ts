import { writeParam } from "./query.js";
import { tablePages } from "./table-pages.js";

interface RowNode {
  row: HTMLTableRowElement | undefined;
  index: number;
  children: RowNode[];
}

const value = (cell: Element | undefined | null): string => cell?.getAttribute("data-v") ?? "";

const sameKey = (a: Element | undefined | null, b: Element | undefined | null): boolean =>
  value(a) === value(b) && a?.getAttribute("data-t") === b?.getAttribute("data-t");

const firstPaint = new WeakMap<HTMLTableRowElement, number>();

function rowTree(rows: HTMLTableRowElement[]): RowNode {
  const root: RowNode = { row: undefined, index: -1, children: [] };
  const stack: RowNode[] = [root];
  rows.forEach((row, at) => {
    if (!firstPaint.has(row)) firstPaint.set(row, at);
    const node: RowNode = { row, index: firstPaint.get(row) ?? at, children: [] };
    if (row.dataset.hmKind === "subtotal") {
      const level = Math.max(1, Number(row.dataset.hmLevel) || 1);
      stack.length = Math.min(stack.length, level);
      (stack[stack.length - 1] ?? root).children.push(node);
      stack.push(node);
      return;
    }
    (stack[stack.length - 1] ?? root).children.push(node);
  });
  return root;
}

export function sortRows(
  table: HTMLTableElement,
  column: number,
  order: "asc" | "desc",
  numeric: boolean,
): void {
  const body = table.tBodies[0];
  if (!body) return;
  const isText = (cell: Element | undefined) => (cell?.getAttribute("data-t") === "n" ? 0 : 1);
  const rank = (cell: Element | undefined) => Number(cell?.getAttribute("data-hm-rank") ?? 0);
  const compare = (a: RowNode, b: RowNode): number => {
    const ao = a.row?.dataset.hmKind === "other";
    const bo = b.row?.dataset.hmKind === "other";
    if (ao !== bo) return ao ? 1 : -1;
    const va = value(a.row?.cells[column]);
    const vb = value(b.row?.cells[column]);
    if (va === "" || vb === "") return va === vb ? a.index - b.index : va === "" ? 1 : -1;
    const ca = a.row?.cells[column];
    const cb = b.row?.cells[column];
    const c =
      numeric || isText(ca) + isText(cb) === 0
        ? Number(va) - Number(vb)
        : isText(ca) - isText(cb) || rank(ca) - rank(cb) || (va < vb ? -1 : va > vb ? 1 : 0);
    return (order === "asc" ? c : -c) || a.index - b.index;
  };
  const ordered: HTMLTableRowElement[] = [];
  const walk = (node: RowNode) => {
    for (const child of [...node.children].sort(compare)) {
      if (child.row) ordered.push(child.row);
      walk(child);
    }
  };
  walk(rowTree([...body.rows]));
  for (const row of ordered) body.append(row);
  groupRepeats(table);
}

function groupRepeats(table: HTMLTableElement): void {
  const body = table.tBodies[0];
  if (!body || body.querySelector("[data-hm-kind=subtotal]")) return;
  const width = table.tHead?.querySelectorAll("th.hm-key").length ?? 0;
  let previous: HTMLTableRowElement | undefined;
  for (const row of body.rows) {
    if (row.hasAttribute("data-hm-off") || row.hasAttribute("data-hm-miss")) continue;
    if (row.dataset.hmKind !== "row") {
      previous = undefined;
      continue;
    }
    for (let i = 0; i < width - 1; i++) {
      const same =
        previous !== undefined &&
        Array.from({ length: i + 1 }, (_, j) => j).every((j) =>
          sameKey(previous?.cells[j], row.cells[j]),
        );
      const cell = row.cells[i];
      const span = cell?.querySelector("span");
      if (!cell || !span) continue;
      span.classList.toggle("hm-sr", same);
      if (same) cell.removeAttribute("title");
      else cell.setAttribute("title", span.textContent ?? "");
    }
    previous = row;
  }
}

// A text cell a spreadsheet would run as a formula is prefixed with '.
function field(text: string, isText: boolean): string {
  const safe = isText && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]|^\s|\s$/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

// RFC 4180 CSV with CRLF line ends.
export function tableCsv(table: HTMLTableElement, searched = false): string {
  const lines: string[] = [];
  const line = (cells: Iterable<HTMLTableCellElement>, header: boolean) => {
    const out: string[] = [];
    for (const cell of cells) {
      const text = header
        ? (cell.dataset.csv ?? cell.textContent ?? "").trim()
        : (cell.getAttribute("data-v") ?? "");
      const key = cell.classList.contains("hm-key") && cell.getAttribute("data-t") !== "n";
      out.push(field(text, header || key));
      for (let i = 1; i < cell.colSpan; i++) out.push("");
    }
    lines.push(out.join(","));
  };
  for (const row of table.tHead?.rows ?? []) line(row.cells, true);
  for (const body of table.tBodies)
    for (const row of body.rows)
      if (!searched || (row.dataset.hmKind === "row" && !row.hasAttribute("data-hm-miss")))
        line(row.cells, false);
  if (!searched) for (const row of table.tFoot?.rows ?? []) line(row.cells, false);
  return `${lines.join("\r\n")}\r\n`;
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([`\uFEFF${text}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The browser's focus scrolling ignores the pinned key column, so a focused header can stay
// under it.
function revealFocus(wrap: HTMLElement, table: HTMLTableElement, signal: AbortSignal): void {
  wrap.addEventListener(
    "focusin",
    (event) => {
      const target = event.target as HTMLElement;
      const pinned = [...(table.tHead?.rows[0]?.cells ?? [])].filter(
        (cell) => getComputedStyle(cell).left !== "auto",
      );
      if (target === wrap || pinned.length === 0 || pinned.some((cell) => cell.contains(target)))
        return;
      const edge = Math.max(...pinned.map((cell) => cell.getBoundingClientRect().right));
      const covered = edge - target.getBoundingClientRect().left;
      if (covered > 0) wrap.scrollLeft -= covered + 8;
    },
    { signal },
  );
}

// CSS sticky cannot pin to the viewport here: on a phone the card scrolls sideways, so it
// becomes the sticky container.
export function pinToViewport(table: HTMLTableElement, signal: AbortSignal): () => void {
  const head = [...(table.tHead?.rows[0]?.cells ?? [])];
  const foot = [...(table.tFoot?.rows[0]?.cells ?? [])];
  const bars = document.querySelectorAll<HTMLElement>(".hm-nav,.hm-band-controls");
  const coveredTop = (box: DOMRect) => {
    let top = 0;
    for (const bar of bars) {
      const r = bar.getBoundingClientRect();
      if (r.bottom > top && r.top <= Number.parseFloat(getComputedStyle(bar).top) + 0.5)
        if (r.left < box.right && r.right > box.left) top = r.bottom;
    }
    return top;
  };
  let queued = false;
  const update = () => {
    queued = false;
    if (signal.aborted) return;
    const box = table.getBoundingClientRect();
    const room = Math.max(
      0,
      box.height -
        (table.tHead?.getBoundingClientRect().height ?? 0) -
        (table.tFoot?.getBoundingClientRect().height ?? 0),
    );
    const down = Math.min(room, Math.max(0, coveredTop(box) - box.top));
    const up = Math.min(room, Math.max(0, box.bottom - window.innerHeight));
    for (const cell of head) cell.style.transform = down > 0 ? `translateY(${down}px)` : "";
    for (const cell of foot) cell.style.transform = up > 0 ? `translateY(${-up}px)` : "";
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(update);
  };
  addEventListener("scroll", queue, { signal, passive: true, capture: true });
  addEventListener("resize", queue, { signal });
  update();
  return queue;
}

function naturalWidths(table: HTMLTableElement, columns: HTMLTableCellElement[]): number[] {
  const probes = columns.map((th) => {
    const placed: HTMLElement[] = [];
    for (const body of table.tBodies)
      for (const row of body.rows) {
        const span = row.cells[th.cellIndex]?.querySelector<HTMLElement>("span:not(.hm-sr, .hm-m)");
        if (!span) continue;
        const probe = span.cloneNode(true) as HTMLElement;
        probe.style.cssText =
          "position:absolute;visibility:hidden;width:max-content;max-width:none;white-space:nowrap";
        span.after(probe);
        placed.push(probe);
      }
    return placed;
  });
  const widths = columns.map((th, i) => {
    let widest = th.querySelector("button")?.getBoundingClientRect().width ?? 0;
    for (const probe of probes[i] ?? [])
      widest = Math.max(widest, probe.getBoundingClientRect().width);
    const style = getComputedStyle(th);
    return widest + Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
  });
  for (const placed of probes) for (const probe of placed) probe.remove();
  return widths;
}

function fitKeys(table: HTMLTableElement, wrap: HTMLElement, signal: AbortSignal): () => void {
  const head = [...(table.tHead?.rows[0]?.cells ?? [])];
  const keys = head.filter((th) => th.classList.contains("hm-key"));
  if (keys.length < 2) return () => {};
  let room = -1;
  const fit = () => {
    const style = getComputedStyle(wrap);
    const width =
      wrap.clientWidth -
      Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight);
    if (width === room) return;
    room = width;
    table.classList.remove("hm-shrink");
    for (const th of keys) th.style.removeProperty("--hm-w");
    if (keys.some((th) => getComputedStyle(th).maxWidth === "0px")) return;
    const last = keys[keys.length - 1] as HTMLTableCellElement;
    const lastWidth = last.getBoundingClientRect().width;
    const metrics = head
      .filter((th) => !th.classList.contains("hm-key"))
      .reduce((sum, th) => sum + th.getBoundingClientRect().width, 0);
    if (
      table.getBoundingClientRect().width <= room + 0.5 &&
      (naturalWidths(table, [last])[0] ?? 0) <= lastWidth + 0.5
    )
      return;
    const natural = naturalWidths(table, keys);
    const longest = Math.max(...natural);
    const label = natural.map((w) => w * 2 <= longest);
    const hug = natural.reduce((sum, w, i) => sum + (label[i] ? w + 1 : 0), 0);
    const long = natural.reduce((sum, w, i) => sum + (label[i] ? 0 : w), 0);
    const budget = Math.max(0, room - metrics - hug);
    table.classList.add("hm-shrink");
    keys.forEach((th, i) => {
      const w = natural[i] ?? 0;
      th.style.setProperty("--hm-w", `${label[i] ? w + 1 : (budget * w) / long}px`);
    });
  };
  fit();
  const observer = new ResizeObserver(fit);
  observer.observe(wrap);
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  const refit = () => {
    if (signal.aborted) return;
    room = -1;
    fit();
  };
  document.fonts?.ready.then(refit);
  return refit;
}

function markOverflow(
  card: HTMLElement,
  wrap: HTMLElement,
  table: HTMLTableElement,
  signal: AbortSignal,
): void {
  const cue = document.createElement("button");
  cue.type = "button";
  cue.className = "hm-more-cue";
  cue.tabIndex = -1;
  cue.setAttribute("aria-hidden", "true");
  cue.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  card.append(cue);
  const head = [...(table.tHead?.rows[0]?.cells ?? [])];
  const mark = () => {
    const scrolled = wrap.scrollLeft > 0;
    const more = wrap.scrollWidth - wrap.clientWidth - wrap.scrollLeft > 1;
    wrap.classList.toggle("hm-sx", scrolled);
    wrap.classList.toggle("hm-more", more);
    cue.hidden = scrolled || !more;
    const last = head.at(-1);
    if (cue.hidden || !last) return;
    const cell = last.getBoundingClientRect();
    const top = card.getBoundingClientRect().top + card.clientTop;
    cue.style.top = `${cell.top + cell.height / 2 - top}px`;
    cue.style.left = `${wrap.offsetLeft + wrap.clientWidth}px`;
  };
  mark();
  cue.addEventListener(
    "click",
    () => {
      const left = wrap.getBoundingClientRect().left + wrap.clientLeft;
      const pinned = Math.max(
        0,
        ...head
          .filter((th) => getComputedStyle(th).left !== "auto")
          .map((th) => th.getBoundingClientRect().right - left),
      );
      const open = wrap.clientWidth - pinned;
      const step = open > 0 ? open : wrap.clientWidth / 2;
      const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
      wrap.scrollBy({ left: step, behavior: smooth ? "smooth" : "auto" });
    },
    { signal },
  );
  wrap.addEventListener("scroll", mark, { signal, passive: true });
  if (wrap.classList.contains("hm-grow")) {
    let queued = false;
    const queue = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        if (!signal.aborted) mark();
      });
    };
    addEventListener("scroll", queue, { signal, passive: true, capture: true });
  }
  const observer = new ResizeObserver(mark);
  observer.observe(card);
  observer.observe(wrap);
  observer.observe(table);
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      cue.remove();
      wrap.classList.remove("hm-sx", "hm-more");
    },
    { once: true },
  );
}

interface Sorted {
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

function tableView(
  card: HTMLElement,
  table: HTMLTableElement,
  live: HTMLElement,
  signal: AbortSignal,
  resized: () => void,
): { sorted: (sort: Sorted) => void; searching: () => boolean } {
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
  const none = { sorted: () => {}, searching: () => false };
  if (!body || (!search && !pager)) return none;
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

export function wireTable(card: HTMLElement, signal: AbortSignal): void {
  const table = card.querySelector<HTMLTableElement>("table.hm-table");
  if (!table) return;
  const wrap = table.closest<HTMLElement>(".hm-table-wrap");
  if (wrap) revealFocus(wrap, table, signal);
  const refit = wrap ? fitKeys(table, wrap, signal) : () => {};
  const repin = wrap?.classList.contains("hm-grow") ? pinToViewport(table, signal) : () => {};
  const live = document.createElement("div");
  live.className = "hm-sr";
  live.setAttribute("aria-live", "polite");
  card.append(live);
  signal.addEventListener("abort", () => live.remove(), { once: true });
  const view = tableView(card, table, live, signal, () => {
    refit();
    repin();
  });
  const marks = [...table.querySelectorAll<HTMLButtonElement>("button.hm-win")];
  const close = () => {
    for (const mark of marks) mark.parentElement?.classList.remove("hm-open");
  };
  const place = (box: HTMLElement) => {
    const tip = box.querySelector<HTMLElement>(".hm-win-tip");
    if (!tip || !wrap) return;
    const clip = wrap.getBoundingClientRect();
    const left = Math.max(clip.left, 0) + 4;
    const right = Math.min(clip.right, window.innerWidth) - 4;
    tip.style.translate = "";
    tip.style.maxWidth = `${Math.max(120, Math.min(260, right - left))}px`;
    const rect = tip.getBoundingClientRect();
    const shift = rect.left < left ? left - rect.left : rect.right > right ? right - rect.right : 0;
    if (shift !== 0) tip.style.translate = `${shift}px 0`;
  };
  for (const mark of marks) {
    const box = mark.parentElement;
    if (!box) continue;
    const show = () => {
      place(box);
      requestAnimationFrame(() => {
        if (!signal.aborted) place(box);
      });
    };
    mark.addEventListener(
      "click",
      (event) => {
        event.stopPropagation();
        const open = !box.classList.contains("hm-open");
        close();
        box.classList.toggle("hm-shut", !open);
        box.classList.toggle("hm-open", open);
        show();
      },
      { signal },
    );
    mark.addEventListener("mousemove", () => box.classList.remove("hm-shut"), { signal });
    box.addEventListener("mouseenter", show, { signal });
    box.addEventListener("mouseleave", () => box.classList.remove("hm-shut"), { signal });
    mark.addEventListener(
      "focus",
      () => {
        box.classList.remove("hm-shut");
        show();
      },
      { signal },
    );
    mark.addEventListener(
      "blur",
      () => {
        box.classList.remove("hm-shut");
        box.classList.remove("hm-open");
      },
      { signal },
    );
  }
  if (marks.length > 0) {
    wrap?.addEventListener(
      "scroll",
      () => {
        for (const mark of marks) if (mark.parentElement) place(mark.parentElement);
      },
      { signal },
    );
    document.addEventListener("click", close, { signal });
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        for (const mark of marks) {
          const box = mark.parentElement;
          const tip = box?.querySelector<HTMLElement>(".hm-win-tip");
          if (box && tip && getComputedStyle(tip).display !== "none") box.classList.add("hm-shut");
        }
        close();
      },
      { signal },
    );
  }
  const headers = [...(table.tHead?.querySelectorAll<HTMLTableCellElement>("th") ?? [])];
  for (const th of headers) {
    const button = th.querySelector<HTMLButtonElement>("button.hm-sort");
    button?.addEventListener(
      "click",
      () => {
        const numeric = th.dataset.hmNum === "1";
        const state = th.getAttribute("aria-sort");
        const order =
          state === "descending"
            ? "asc"
            : state === "ascending"
              ? "desc"
              : numeric
                ? "desc"
                : "asc";
        sortRows(table, th.cellIndex, order, numeric);
        for (const other of headers) other.setAttribute("aria-sort", "none");
        th.setAttribute("aria-sort", order === "asc" ? "ascending" : "descending");
        view.sorted({ column: th.cellIndex, order, numeric });
        live.textContent = `Sorted by ${button.textContent?.trim() ?? ""}, ${order === "asc" ? "ascending" : "descending"}`;
      },
      { signal },
    );
  }
  const csv = card.querySelector<HTMLButtonElement>("button[data-hm-csv]");
  if (csv) {
    csv.hidden = false;
    csv.addEventListener(
      "click",
      () => download(`${csv.dataset.hmCsv ?? "table"}.csv`, tableCsv(table, view.searching())),
      { signal },
    );
  }
  if (wrap) markOverflow(card, wrap, table, signal);
}
