function line(className: string, text: string): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
}

/**
 * Tooltips and keyboard moves for a grid of cells drawn as a table, the cohort grid (prefix
 * hm-co) and the heatmap (hm-hx): each cell's data-hm-h, data-hm-v and data-hm-n become the
 * tip's heading, the value named seriesName and its note, pinned above the grid on a narrow card.
 */
export function attachGrid(
  grid: HTMLElement,
  prefix: string,
  seriesName: string,
  signal: AbortSignal,
): void {
  let tip: HTMLDivElement | undefined;
  let current: HTMLElement | undefined;

  const readout = grid.querySelector<HTMLElement>(`.${prefix}-ro`);
  const pinned = () => readout !== null && getComputedStyle(readout).display !== "none";

  const hide = () => {
    current?.classList.remove("hm-on");
    current = undefined;
    readout?.classList.remove("hm-on");
    if (tip) tip.style.display = "none";
  };

  const show = (cell: HTMLElement, x: number, y: number) => {
    if (cell !== current) {
      current?.classList.remove("hm-on");
      current = cell;
      cell.classList.add("hm-on");
      tip ??= grid.appendChild(line("hm-tip", ""));
      tip.setAttribute("aria-hidden", "true");
      const row = document.createElement("div");
      row.className = "hm-tip-r";
      const name = document.createElement("span");
      name.className = "hm-tip-n";
      name.textContent = seriesName;
      const value = document.createElement("span");
      value.className = "hm-tip-v";
      value.textContent = cell.dataset.hmV ?? "";
      row.append(name, value);
      tip.replaceChildren(line("hm-tip-h", cell.dataset.hmH ?? ""), row);
      if (cell.dataset.hmN) tip.append(line("hm-tip-s", cell.dataset.hmN));
      if (cell.dataset.hmP) {
        const progress = line("hm-tip-s", cell.dataset.hmP);
        const swatch = document.createElement("i");
        swatch.className = "hm-tip-hatch";
        progress.prepend(swatch);
        tip.append(progress);
      }
      tip.style.display = "flex";
    }
    if (!tip) return;
    const host = pinned() ? readout : grid;
    if (host && tip.parentElement !== host) host.appendChild(tip);
    readout?.classList.toggle("hm-on", host === readout);
    if (host === readout) {
      tip.style.left = "";
      tip.style.top = "";
      return;
    }
    const frame = grid.getBoundingClientRect();
    const px = x - frame.left;
    const py = y - frame.top;
    let left = px + 14;
    if (left + tip.offsetWidth > frame.width) left = px - 14 - tip.offsetWidth;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${Math.max(0, py + 14)}px`;
  };

  const cellOf = (event: Event) =>
    (event.target as Element | null)?.closest<HTMLElement>("td[data-hm-h]") ?? undefined;

  const point = (event: PointerEvent) => {
    const cell = cellOf(event);
    if (cell === undefined) hide();
    else show(cell, event.clientX, event.clientY);
  };
  grid.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType !== "touch") point(event);
    },
    { signal },
  );
  grid.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "touch") point(event);
    },
    { signal },
  );
  grid.addEventListener(
    "pointerleave",
    (event) => {
      if (event.pointerType !== "touch") hide();
    },
    { signal },
  );
  const showAt = (cell: HTMLElement) => {
    const box = cell.getBoundingClientRect();
    show(cell, box.left + box.width / 2, box.bottom - 10);
  };
  const focusable = (cell: Element | null | undefined): cell is HTMLElement =>
    cell instanceof HTMLElement && cell.matches("td[data-hm-h]");
  grid.addEventListener(
    "focusin",
    (event) => {
      const cell = cellOf(event);
      if (cell === undefined) return;
      for (const other of grid.querySelectorAll<HTMLElement>("td[data-hm-h][tabindex='0']"))
        if (other !== cell) other.tabIndex = -1;
      cell.tabIndex = 0;
      showAt(cell);
    },
    { signal },
  );
  grid.addEventListener(
    "focusout",
    (event) => {
      if (!grid.contains(event.relatedTarget as Node | null)) hide();
    },
    { signal },
  );
  grid.addEventListener(
    "keydown",
    (event) => {
      const cell = cellOf(event);
      if (cell === undefined) return;
      if (event.key === "Escape") {
        hide();
        return;
      }
      const { cellIndex } = cell as HTMLTableCellElement;
      const row = cell.parentElement as HTMLTableRowElement;
      const rows = [...(cell.closest("table")?.rows ?? [])];
      const at = rows.indexOf(row);
      const target = (r: HTMLTableRowElement | undefined, index: number) => {
        for (let i = Math.min(index, (r?.cells.length ?? 0) - 1); i >= 0; i--)
          if (focusable(r?.cells[i])) return r?.cells[i] as HTMLElement;
        return undefined;
      };
      const next =
        event.key === "ArrowRight"
          ? row.cells[cellIndex + 1]
          : event.key === "ArrowLeft"
            ? row.cells[cellIndex - 1]
            : event.key === "ArrowDown"
              ? target(rows[at + 1], cellIndex)
              : event.key === "ArrowUp"
                ? target(rows[at - 1], cellIndex)
                : undefined;
      if (event.key.startsWith("Arrow")) event.preventDefault();
      if (focusable(next)) next.focus();
    },
    { signal },
  );
  grid.querySelector(`.${prefix}-wrap`)?.addEventListener(
    "scroll",
    (event) => {
      const wrap = event.currentTarget as HTMLElement;
      wrap.classList.toggle(`${prefix}-sx`, wrap.scrollLeft > 0);
      const owner = grid.getRootNode() as Document | ShadowRoot;
      if (current !== undefined && (current === owner.activeElement || pinned())) showAt(current);
      else hide();
    },
    { signal, passive: true },
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (current !== undefined && !event.composedPath().includes(grid)) hide();
    },
    { signal },
  );
  window.addEventListener("beforeprint", hide, { signal });
  signal.addEventListener(
    "abort",
    () => {
      hide();
      tip?.remove();
    },
    { once: true },
  );
}
