function line(className: string, text: string): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
}

export function attachCohort(grid: HTMLElement): void {
  let tip: HTMLDivElement | undefined;
  let current: HTMLElement | undefined;

  const hide = () => {
    current?.classList.remove("hm-on");
    current = undefined;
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
      name.textContent = "Retained";
      const value = document.createElement("span");
      value.className = "hm-tip-v";
      value.textContent = cell.dataset.hmV ?? "";
      row.append(name, value);
      tip.replaceChildren(line("hm-tip-h", cell.dataset.hmH ?? ""), row);
      for (const extra of [cell.dataset.hmN, cell.dataset.hmP])
        if (extra) tip.append(line("hm-tip-s", extra));
      tip.style.display = "flex";
    }
    if (!tip) return;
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
  grid.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "touch") point(event);
  });
  grid.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch") point(event);
  });
  grid.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "touch") hide();
  });
  grid.querySelector(".hm-co-wrap")?.addEventListener("scroll", hide, { passive: true });
  document.addEventListener("pointerdown", (event) => {
    if (current !== undefined && !grid.contains(event.target as Node)) hide();
  });
  window.addEventListener("beforeprint", hide);
}
