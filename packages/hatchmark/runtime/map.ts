import { canPick } from "./picks.js";

interface RuntimeMap {
  label: string;
  none: string;
  regions: Record<string, { n: string; v?: string; k?: string; s?: string }>;
  order: string[];
  keys?: Record<string, string>;
}

const SVG_NS = "http://www.w3.org/2000/svg";
/**
 * How far from a dot's centre, in screen pixels, a pointer still picks it: half its 24 px tap
 * target. WebKit hit-tests a non-scaling stroke at its scaled width, so the runtime checks the
 * distance itself.
 */
const DOT_REACH = 12;

function div(className: string, text?: string): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function attachMap(figure: HTMLElement, signal: AbortSignal): void {
  const source = figure.querySelector(":scope > script[type='application/json']");
  if (!source?.textContent) return;
  const data = JSON.parse(source.textContent) as RuntimeMap;
  const list = figure.querySelector<HTMLElement>(".hm-map-list");
  const rows = new Map(
    [...(list?.querySelectorAll<HTMLElement>("li[data-hm-r]") ?? [])].map((li) => [
      li.getAttribute("data-hm-r") ?? "",
      li,
    ]),
  );
  const order = data.order;
  const live = div("hm-sr");
  live.setAttribute("aria-live", "polite");
  figure.append(live);
  let tip: HTMLDivElement | undefined;
  let current: string | undefined;
  signal.addEventListener(
    "abort",
    () => {
      select(undefined, false);
      live.remove();
      tip?.remove();
    },
    { once: true },
  );

  const outline = (svg: SVGSVGElement, id: string | undefined) => {
    const layer = svg.querySelector(".hm-hover");
    if (!layer) return;
    layer.replaceChildren();
    if (id === undefined) return;
    const shape = svg.querySelector(`.hm-regions [data-hm-r="${CSS.escape(id)}"]`);
    const d = shape?.getAttribute("d");
    if (!d) return;
    for (const [className, width] of [
      ["hm-halo", 3.5],
      ["hm-outline", 1.5],
    ] as const) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", className);
      path.setAttribute("stroke-width", String(width));
      path.setAttribute("vector-effect", "non-scaling-stroke");
      path.setAttribute("stroke-linejoin", "round");
      layer.append(path);
    }
  };

  const tooltip = (id: string): HTMLDivElement => {
    const region = data.regions[id];
    tip ??= figure.appendChild(div("hm-tip"));
    tip.setAttribute("aria-hidden", "true");
    tip.replaceChildren(div("hm-tip-h", region?.n ?? id));
    const row = div("hm-tip-r");
    const label = document.createElement("span");
    label.className = "hm-tip-n";
    label.textContent = data.label;
    const value = document.createElement("span");
    value.className = "hm-tip-v";
    value.textContent = region?.v ?? data.none;
    row.append(label, value);
    tip.append(row);
    for (const extra of [region?.k, region?.s])
      if (extra) tip.append(div("hm-tip-s hm-tip-k", extra));
    tip.style.display = "flex";
    return tip;
  };

  const place = (x: number, y: number) => {
    if (!tip) return;
    const frame = figure.getBoundingClientRect();
    const px = x - frame.left;
    const py = y - frame.top;
    let left = px + 14;
    if (left + tip.offsetWidth > frame.width) left = px - 14 - tip.offsetWidth;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${Math.max(0, Math.min(frame.height - tip.offsetHeight, py + 14))}px`;
  };

  const symbols = (id: string) =>
    figure.querySelectorAll(
      `.hm-map-symbols [data-hm-r="${CSS.escape(id)}"],.hm-map-dots [data-hm-r="${CSS.escape(id)}"]`,
    );
  const select = (id: string | undefined, scroll: boolean) => {
    if (id === current) return;
    if (current !== undefined) {
      rows.get(current)?.classList.remove("hm-on");
      for (const circle of symbols(current)) circle.classList.remove("hm-on");
    }
    current = id;
    if (id !== undefined) for (const circle of symbols(id)) circle.classList.add("hm-on");
    for (const svg of figure.querySelectorAll<SVGSVGElement>("svg[data-hm-kind=map]"))
      outline(svg, id);
    if (id === undefined) {
      if (tip) tip.style.display = "none";
      return;
    }
    const row = rows.get(id);
    row?.classList.add("hm-on");
    if (scroll && row && list) {
      const top = row.offsetTop - list.offsetTop;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (top + row.offsetHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = top + row.offsetHeight - list.clientHeight;
    }
  };

  const hitAt = (event: PointerEvent) => {
    let dot: Element | undefined;
    let under: Element | undefined;
    let far = DOT_REACH;
    const page = figure.getRootNode() as Document | ShadowRoot;
    for (const hit of page.elementsFromPoint(event.clientX, event.clientY)) {
      const mark = hit.closest(".hm-dot");
      if (mark === null) {
        under ??= hit;
        continue;
      }
      const b = hit.getBoundingClientRect();
      const d = Math.hypot(
        b.left + b.width / 2 - event.clientX,
        b.top + b.height / 2 - event.clientY,
      );
      if (d <= far) {
        far = d;
        dot = mark;
      }
    }
    return dot ?? under;
  };
  const target = (event: PointerEvent) =>
    hitAt(event)?.closest<Element>("[data-hm-r]")?.getAttribute("data-hm-r") ?? undefined;
  const shown = (element: Element) =>
    element.closest<HTMLElement>(".hm-map-layers")?.checkVisibility() ?? true;

  const point = (event: PointerEvent, scroll: boolean) => {
    const id = target(event);
    select(id, scroll);
    if (id === undefined) return;
    tooltip(id);
    const inset = (event.target as Element | null)
      ?.closest(".hm-inset-hit")
      ?.getBoundingClientRect();
    if (inset) place(inset.right, inset.top);
    else place(event.clientX, event.clientY);
  };
  const picks = figure.hasAttribute("data-hm-pick");
  const picked = (id: string) => figure.dispatchEvent(new CustomEvent("hm-pick", { detail: id }));
  const plot = figure.querySelector<HTMLElement>(".hm-map-frame");
  for (const [area, scroll] of [
    [plot, true],
    [list, false],
  ] as const) {
    area?.addEventListener("pointermove", (event) => point(event, scroll), { signal });
    area?.addEventListener(
      "pointerdown",
      (event) => {
        if ((event.target as Element).closest(".hm-dot")) event.preventDefault();
        if (event.pointerType === "touch") point(event, scroll);
      },
      { signal },
    );
    area?.addEventListener(
      "pointerleave",
      (event) => {
        if (event.pointerType !== "touch") select(undefined, false);
      },
      { signal },
    );
    if (picks) {
      area?.addEventListener(
        "click",
        (event) => {
          const id = target(event as PointerEvent);
          if (id !== undefined) picked(id);
        },
        { signal },
      );
    }
  }
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (current !== undefined && !event.composedPath().includes(figure)) select(undefined, false);
    },
    { signal },
  );
  window.addEventListener("beforeprint", () => select(undefined, false), { signal });
  for (const svg of figure.querySelectorAll<SVGSVGElement>("svg[data-hm-kind=map]")) {
    svg.setAttribute("tabindex", "0");
    svg.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") {
          select(undefined, false);
          return;
        }
        if (picks && current !== undefined && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          picked(current);
          return;
        }
        const step =
          event.key === "ArrowRight" || event.key === "ArrowDown"
            ? 1
            : event.key === "ArrowLeft" || event.key === "ArrowUp"
              ? -1
              : 0;
        if (step === 0 || order.length === 0) return;
        event.preventDefault();
        const at = current === undefined ? (step > 0 ? -1 : order.length) : order.indexOf(current);
        const id = order[Math.max(0, Math.min(order.length - 1, at + step))] as string;
        select(id, true);
        const row = rows.get(id);
        const anchor =
          svg.querySelector(`.hm-inset-hit[data-hm-r="${CSS.escape(id)}"]`) ??
          svg.querySelector(`.hm-regions [data-hm-r="${CSS.escape(id)}"]`) ??
          [
            ...figure.querySelectorAll(`.hm-map-dots [data-hm-r="${CSS.escape(id)}"] .hm-dot-v`),
          ].find(shown) ??
          (row?.checkVisibility() ? row : undefined);
        const box = anchor?.getBoundingClientRect();
        if (box) {
          tooltip(id);
          place(box.left + box.width / 2, box.top + box.height / 2);
        } else if (tip) tip.style.display = "none";
        const region = data.regions[id];
        live.textContent = [
          region?.n ?? id,
          region?.v ?? data.none,
          region?.k,
          region?.s,
          picks && canPick(figure.dataset.hmPick ?? "", data.keys?.[id], figure)
            ? "Enter filters the page"
            : undefined,
        ]
          .filter(Boolean)
          .join(", ");
      },
      { signal },
    );
    svg.addEventListener("blur", () => select(undefined, false), { signal });
  }
}
