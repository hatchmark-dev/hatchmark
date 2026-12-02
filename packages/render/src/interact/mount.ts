// WebKit does not scroll a focused, clipped table with the arrow keys, so the runtime does. The KPI
// tooltip is position:fixed so the strip's overflow does not clip it, and .hm-root's container-type
// makes .hm-root its containing block.

import { attachGrid } from "./cohort.js";
import { ownKpi, wireKpiAbout } from "./kpi-about.js";
import { attachMap } from "./map.js";
import { attachMarks, scatterPoints } from "./marks.js";
import { writeParam } from "./period-control.js";
import { canPick, listenForPicks, paintPicks, tagPicks } from "./picks.js";
import { pinToViewport, wireTable } from "./table.js";
import { attachZoom, type Lifetime, prepareZoom, resetZoom, zoomLabel, zoomTo } from "./zoom.js";

interface RuntimeSeries {
  label: string;
  color: number | string;
  group?: number;
  name?: string;
  v: (number | null)[];
  text: string[];
  short: string[];
  y?: (number | null)[];
  pct?: string[];
  partial?: number[];
}

interface RuntimeChart {
  kind: "line" | "bar" | "pie" | "scatter";
  swatch: "line" | "square";
  colors?: number[];
  cuts?: number[];
  groups?: string[];
  ordered?: true;
  headers: string[];
  series: RuntimeSeries[];
  total?: string[];
  heads?: string[];
  status?: string[];
  totalStatus?: string[];
  targets?: { label: string; text: string[]; pace?: string[]; att?: string[] }[];
  notes?: { label: string; when: string; text?: string; at: [number, number] }[];
  keys?: (string | null)[];
}

const notesAt = (chart: RuntimeChart, index: number) =>
  (chart.notes ?? []).filter((note) => note.at[0] <= index && index <= note.at[1]);

const SVG_NS = "http://www.w3.org/2000/svg";

const numbers = (svg: Element, name: string): number[] =>
  (svg.getAttribute(`data-hm-${name}`) ?? "").split(",").map(Number);

const SCATTER_PICK = 24;

const span = (svg: Element, name: string, parts: number): [number, number] => {
  const [a = 0, b = 0] = numbers(svg, name);
  return [a, parts > 0 ? (b - a) / parts : 0];
};

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgElement(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function attach(
  figure: HTMLElement,
  chart: RuntimeChart,
  signal: AbortSignal,
  remount: Lifetime["remount"],
): void {
  const life: Lifetime = { signal, remount };
  const n = chart.headers.length;
  const zooms =
    figure.closest("[data-hm-zoom]") !== null && (chart.kind === "line" || chart.kind === "bar");
  let brush: { svg: SVGSVGElement; anchor: number; head: number; mark?: SVGElement } | undefined;
  let drag: { pointerId: number; x: number; moved: boolean } | undefined;
  if (zooms) {
    for (const svg of figure.querySelectorAll("svg[data-hm-kind]")) {
      svg.setAttribute("aria-keyshortcuts", "Shift+ArrowLeft Shift+ArrowRight Enter");
    }
  }
  const picks = chart.keys !== undefined && figure.hasAttribute("data-hm-pick");
  const picked = (index: number) =>
    figure.dispatchEvent(new CustomEvent("hm-pick", { detail: index }));
  if (picks) {
    for (const svg of figure.querySelectorAll("svg[data-hm-kind]")) {
      svg.setAttribute("aria-keyshortcuts", "Enter");
    }
  }
  const kpi = figure.classList.contains("hm-kpi");
  const live = element("div", "hm-sr");
  live.setAttribute("aria-live", "polite");
  figure.append(live);
  let tip: HTMLDivElement | undefined;
  let overlay: SVGElement | undefined;
  let current: { svg: SVGSVGElement; index: number; quiet: boolean } | undefined;
  signal.addEventListener(
    "abort",
    () => {
      hide(true);
      clearBrush();
      live.remove();
      tip?.remove();
    },
    { once: true },
  );

  const grid = figure.closest(".hm-facets");
  const sync = (index: number) => {
    for (const peer of grid?.querySelectorAll("[data-hm-chart]") ?? []) {
      if (peer !== figure) peer.dispatchEvent(new CustomEvent("hm-sync", { detail: index }));
    }
  };

  const hide = (quiet = false) => {
    overlay?.remove();
    overlay = undefined;
    if (current && chart.kind === "pie") current.svg.classList.remove("hm-dim");
    if (tip) tip.style.display = "none";
    if (current) resetReadout(current.svg);
    if (current && !quiet) sync(-1);
    current = undefined;
  };

  const resetReadout = (svg: SVGSVGElement) => {
    if (!svg.hasAttribute("data-hm-readout")) return;
    let last = -1;
    for (const s of chart.series) {
      for (let i = n - 1; i > last; i--) {
        if (s.v[i] !== null && s.v[i] !== undefined) {
          last = i;
          break;
        }
      }
    }
    if (last >= 0) fillReadout(svg, last);
    const live = svg.querySelector(".hm-rh-live");
    if (live) live.textContent = "";
  };

  const fillReadout = (svg: SVGSVGElement, index: number) => {
    const head = svg.querySelector(".hm-rh");
    if (head) head.textContent = (chart.heads ?? chart.headers)[index] ?? "";
    const status = svg.querySelector(".hm-rs");
    if (status) status.textContent = chart.status?.[index] ?? "";
    const hatched = chart.series.some((s) => s.partial?.includes(index));
    const show = (node: Element | null, on: boolean) =>
      node?.setAttribute("visibility", on ? "visible" : "hidden");
    show(svg.querySelector(".hm-rsw"), hatched && Boolean(chart.status?.[index]));
    chart.series.forEach((s, k) => {
      const value = svg.querySelector(`.hm-rv-${k}`);
      if (value) value.textContent = s.short[index] ?? "";
      const partial = Boolean(s.partial?.includes(index));
      const hatch = svg.querySelector(`.hm-rq-${k}`);
      if (hatch) {
        show(hatch, partial);
        show(svg.querySelector(`.hm-rd-${k}`), !partial);
      }
    });
    chart.targets?.forEach((target, j) => {
      for (const [kind, texts] of [
        ["v", target.text],
        ["p", target.pace],
        ["a", target.att],
      ] as const) {
        const node = svg.querySelector(`.hm-rt${kind}-${j}`);
        if (node) node.textContent = texts?.[index] ?? "";
      }
    });
  };

  const noteBlocks = (index: number) =>
    notesAt(chart, index).map((note) => {
      const block = element("div", "hm-tip-note");
      const head = element("div", "hm-tip-nh", note.label);
      head.append(element("span", "hm-tip-nw", note.when));
      block.append(head);
      if (note.text) block.append(element("div", "hm-tip-nt", note.text));
      return block;
    });

  const noteTip = (index: number) => {
    if (!tip) {
      tip = element("div", chart.swatch === "square" ? "hm-tip hm-tip-sq" : "hm-tip");
      tip.setAttribute("aria-hidden", "true");
      figure.append(tip);
    }
    tip.replaceChildren(...noteBlocks(index));
    tip.style.display = "flex";
  };

  const tooltip = (index: number): HTMLDivElement => {
    if (!tip) {
      tip = element("div", chart.swatch === "square" ? "hm-tip hm-tip-sq" : "hm-tip");
      tip.setAttribute("aria-hidden", "true");
      figure.append(tip);
    }
    tip.replaceChildren(element("div", "hm-tip-h", chart.headers[index] ?? ""));
    const scatter = chart.kind === "scatter";
    const status = chart.status?.[index];
    const hatched = chart.series.some((s) => s.partial?.includes(index));
    if (status) {
      const line = element("div", "hm-tip-s");
      if (hatched) line.append(element("i", "hm-tip-hatch"));
      line.append(status);
      tip.append(line);
    }
    const rows = chart.series
      .map((s, k) => ({ s, k, v: s.v[index] ?? null }))
      .filter(({ s }) => s.text[index] !== "");
    if (rows.length > 1 && !scatter && !chart.groups && !chart.ordered) {
      rows.sort(
        (a, b) =>
          (b.v ?? Number.NEGATIVE_INFINITY) - (a.v ?? Number.NEGATIVE_INFINITY) || a.k - b.k,
      );
    }
    rows.forEach(({ s, k }) => {
      if (s.group !== undefined && chart.series[k - 1]?.group !== s.group) {
        tip?.append(element("div", "hm-tip-g", chart.groups?.[s.group] ?? ""));
      }
      const row = element("div", "hm-tip-r");
      const name = element("span", "hm-tip-n");
      const slot = chart.colors ? chart.colors[index] : s.color;
      const key = `${chart.swatch === "square" ? "f" : "c"}${slot}`;
      if (s.partial?.includes(index)) name.append(element("i", `hm-tip-hatch hm-h-f${slot}`));
      else if (rows.length > 1 && !scatter)
        name.append(element("i", slot === 0 ? "hm-b-context" : `hm-b-${key}`));
      name.append(s.label);
      const value = element("span", "hm-tip-v", s.text[index] ?? "");
      if (s.pct) value.append(element("span", "hm-tip-p", s.pct[index] ?? ""));
      row.append(name, value);
      tip?.append(row);
    });
    if (chart.total) {
      const row = element("div", "hm-tip-r hm-tip-t");
      const value = element("span", "hm-tip-v", chart.total[index] ?? "");
      if (chart.series.some((s) => s.pct)) value.append(element("span", "hm-tip-p"));
      const status = chart.totalStatus?.[index];
      const marked = Boolean(status) && hatched;
      const name = element("span", marked ? "hm-tip-n" : "", marked ? "" : "Total");
      if (marked) name.append(element("i", "hm-tip-hatch"), "Total");
      row.append(name, value);
      tip.append(row);
      if (status) tip.append(element("div", "hm-tip-s hm-tip-ts", status));
    }
    let first = true;
    for (const target of chart.targets ?? []) {
      const text = target.text[index];
      if (!text) continue;
      const row = element("div", first ? "hm-tip-r hm-tip-tt" : "hm-tip-r");
      first = false;
      const name = element("span", "hm-tip-n");
      name.append(element("i", "hm-tip-tg"), target.label);
      row.append(name, element("span", "hm-tip-v", text));
      tip.append(row);
      const detail = (label: string, value: string | undefined) => {
        if (!value) return;
        const line = element("div", "hm-tip-r hm-tip-tr");
        line.append(element("span", "hm-tip-n", label), element("span", "hm-tip-v", value));
        tip?.append(line);
      };
      detail("Pace to date", target.pace?.[index]);
      detail("Attained", target.att?.[index]);
    }
    tip.append(...noteBlocks(index));
    tip.style.display = "flex";
    return tip;
  };

  const place = (svg: SVGSVGElement, x: number, y: number) => {
    if (!tip) return;
    const box = svg.getBoundingClientRect();
    const frame = figure.getBoundingClientRect();
    const scale = box.height / svg.viewBox.baseVal.height;
    const px = box.left - frame.left + (x * box.width) / svg.viewBox.baseVal.width;
    const py = box.top - frame.top + y * scale;
    const bounds = (grid ?? figure).getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    let left = px + 14;
    if (frame.left + left + width > bounds.right) left = px - 14 - width;
    const floor = grid ? box.top - frame.top + (numbers(svg, "plot")[1] ?? 0) * scale : 0;
    tip.style.left = `${Math.max(bounds.left - frame.left, left)}px`;
    tip.style.top = `${Math.max(floor, Math.min(bounds.bottom - frame.top - height, py))}px`;
  };

  const placeKpi = (svg: SVGSVGElement, x: number) => {
    if (!tip) return;
    const box = svg.getBoundingClientRect();
    const px = box.left + (x * box.width) / svg.viewBox.baseVal.width;
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const right = innerWidth - 4;
    const bottom = innerHeight - 4;
    const shown = [...figure.querySelectorAll(":is(.hm-kpi-note, .hm-kpi-note-m)")]
      .map((n) => n.getBoundingClientRect())
      .filter((b) => b.height > 0);
    const noteBottom = (shown[0] ?? box).bottom;
    const row = box.top < noteBottom;
    const note = noteBottom + 4;
    let left = Math.max(4, Math.min(right - width, px - width / 2));
    let top = (row ? figure.getBoundingClientRect().bottom : box.bottom) + 8;
    if (top + height > bottom) {
      const side = px + 14 + width <= right ? px + 14 : px - 14 - width;
      if (!row && note + height <= bottom && side >= 4) {
        left = side;
        top = note;
      } else top = figure.getBoundingClientRect().top - height - 8;
    }
    tip.style.left = tip.style.top = "0";
    const origin = tip.getBoundingClientRect();
    tip.style.left = `${left - origin.left}px`;
    tip.style.top = `${top - origin.top}px`;
  };

  const show = (svg: SVGSVGElement, index: number, quiet = false) => {
    if (current?.svg === svg && current.index === index && (quiet || !current.quiet)) {
      if (quiet && tip) tip.style.display = "none";
      current.quiet = quiet;
      return;
    }
    overlay?.remove();
    if (tip && quiet) tip.style.display = "none";
    current = { svg, index, quiet };
    if (!quiet) sync(index);
    const [left = 0, top = 0, right = 0, bottom = 0] = numbers(svg, "plot");
    if (chart.kind === "scatter") {
      const [cx = 0, cy = 0, radius = 0] = scatterPoints(svg)[index] ?? [];
      overlay = svgElement("g", { class: "hm-hover", "pointer-events": "none" });
      const slot = chart.colors?.[index] ?? 1;
      for (const [grow, width, color] of [
        [2, 3, "card"],
        [4, 2, slot === 0 ? "context" : `c${slot}`],
      ] as const) {
        overlay.append(
          svgElement("circle", {
            cx,
            cy,
            r: radius + grow,
            fill: "none",
            "stroke-width": width,
            "vector-effect": "non-scaling-stroke",
            class: `hm-ring hm-s-${color}`,
          }),
        );
      }
      svg.append(overlay);
      tooltip(index);
      place(svg, cx + radius, cy - radius);
      return;
    }
    if (chart.kind === "line") {
      const [x0, step] = span(svg, "x", n - 1);
      const [d0 = 0, d1 = 1, r0 = 0, r1 = 0] = numbers(svg, "y");
      const x = x0 + index * step;
      const y = (v: number) => r0 + ((v / 2 - d0 / 2) / (d1 / 2 - d0 / 2)) * (r1 - r0);
      overlay = svgElement("g", { class: "hm-hover", "pointer-events": "none" });
      overlay.append(
        svgElement("line", {
          x1: x,
          x2: x,
          y1: top,
          y2: bottom,
          class: "hm-s-borderStrong",
          "vector-effect": "non-scaling-stroke",
        }),
      );
      let highest = bottom;
      chart.series.forEach((s) => {
        const v = (s.y ?? s.v)[index];
        if (v === null || v === undefined) return;
        highest = Math.min(highest, y(v));
        for (const [width, color] of [
          [9, "card"],
          [5, `c${s.color}`],
        ]) {
          overlay?.append(
            svgElement("line", {
              x1: x,
              x2: x,
              y1: y(v),
              y2: y(v),
              "stroke-width": width as number,
              "stroke-linecap": "round",
              "vector-effect": "non-scaling-stroke",
              class: `hm-dot hm-s-${color}`,
            }),
          );
        }
      });
      svg.append(overlay);
      if (svg.hasAttribute("data-hm-readout")) {
        fillReadout(svg, index);
        if (quiet || notesAt(chart, index).length === 0) {
          if (tip) tip.style.display = "none";
          return;
        }
        noteTip(index);
        place(svg, x, top);
        return;
      }
      if (quiet) return;
      tooltip(index);
      if (kpi) placeKpi(svg, x);
      else place(svg, x, highest + 12);
      return;
    }
    if (chart.kind === "pie") {
      const [cx = 0, cy = 0, inner = 0, outer = 0] = numbers(svg, "pie");
      const cuts = chart.cuts ?? [];
      const middle = ((index === 0 ? 0 : (cuts[index - 1] ?? 0)) + (cuts[index] ?? 0)) / 2;
      const radius = (inner + outer) / 2;
      const angle = middle * 2 * Math.PI;
      svg.classList.add("hm-dim");
      svg.querySelectorAll(".hm-slice").forEach((slice, k) => {
        slice.classList.toggle("hm-on", k === index);
      });
      tooltip(index);
      place(svg, cx + radius * Math.sin(angle), cy - radius * Math.cos(angle));
      return;
    }
    const [start, step] = span(svg, "band", n);
    const vertical = svg.getAttribute("data-hm-o") === "v";
    const from = start + index * step;
    overlay = svgElement("rect", {
      x: vertical ? from : left,
      y: vertical ? top : from,
      width: vertical ? step : right - left,
      height: vertical ? bottom - top : step,
      class: "hm-f-text",
      "fill-opacity": 0.05,
      "pointer-events": "none",
    });
    svg.insertBefore(overlay, svg.firstChild);
    if (quiet) return;
    tooltip(index);
    if (vertical) place(svg, from + step, top);
    else place(svg, Math.min(right, (left + right) / 2), from + step);
  };

  const pick = (svg: SVGSVGElement, event: PointerEvent): number => {
    const box = svg.getBoundingClientRect();
    const x = ((event.clientX - box.left) * svg.viewBox.baseVal.width) / box.width;
    const y = ((event.clientY - box.top) * svg.viewBox.baseVal.height) / box.height;
    if (chart.kind === "scatter") {
      const reach = (SCATTER_PICK * svg.viewBox.baseVal.width) / box.width;
      const points = scatterPoints(svg);
      let best = -1;
      let smallest = Number.POSITIVE_INFINITY;
      let top = Number.NEGATIVE_INFINITY;
      points.forEach(([cx = 0, cy = 0, radius = 0, z], i) => {
        if (Math.hypot(x - cx, y - cy) > radius) return;
        const drawn = z ?? i;
        if (radius < smallest || (radius === smallest && drawn > top)) {
          smallest = radius;
          top = drawn;
          best = i;
        }
      });
      if (best >= 0) return best;
      let nearest = Number.POSITIVE_INFINITY;
      points.forEach(([cx = 0, cy = 0, radius = 0], i) => {
        const distance = Math.hypot(x - cx, y - cy) - radius;
        if (distance <= reach && distance < nearest) {
          nearest = distance;
          best = i;
        }
      });
      return best;
    }
    if (chart.kind === "line") {
      const [x0, step] = span(svg, "x", n - 1);
      return n > 1 ? Math.max(0, Math.min(n - 1, Math.round((x - x0) / step))) : 0;
    }
    if (chart.kind === "pie") {
      const [cx = 0, cy = 0, inner = 0, outer = 0] = numbers(svg, "pie");
      const distance = Math.hypot(x - cx, y - cy);
      if (distance < inner - 2 || distance > outer + 4) return -1;
      const turn = (Math.atan2(x - cx, cy - y) / (2 * Math.PI) + 1) % 1;
      const index = (chart.cuts ?? []).findIndex((cut) => turn < cut);
      return index < 0 ? n - 1 : index;
    }
    const [start, step] = span(svg, "band", n);
    const pos = svg.getAttribute("data-hm-o") === "v" ? x : y;
    const index = Math.floor((pos - start) / step);
    return index >= 0 && index < n ? index : -1;
  };

  const column = (svg: SVGSVGElement, event: PointerEvent): number => {
    const box = svg.getBoundingClientRect();
    const x = ((event.clientX - box.left) * svg.viewBox.baseVal.width) / box.width;
    const at =
      chart.kind === "line"
        ? Math.round((x - span(svg, "x", n - 1)[0]) / (span(svg, "x", n - 1)[1] || 1))
        : Math.floor((x - span(svg, "band", n)[0]) / (span(svg, "band", n)[1] || 1));
    return Math.max(0, Math.min(n - 1, at));
  };

  const clearBrush = () => {
    brush?.mark?.remove();
    brush = undefined;
    figure.classList.remove("hm-brushing");
  };

  const drawBrush = (current: NonNullable<typeof brush>) => {
    const { svg } = current;
    const lo = Math.min(current.anchor, current.head);
    const hi = Math.max(current.anchor, current.head);
    const [left = 0, top = 0, right = 0, bottom = 0] = numbers(svg, "plot");
    let from: number;
    let to: number;
    if (chart.kind === "line") {
      const [x0, step] = span(svg, "x", n - 1);
      from = Math.max(left, x0 + (lo - 0.5) * step);
      to = Math.min(right, x0 + (hi + 0.5) * step);
    } else {
      const [start, step] = span(svg, "band", n);
      from = start + lo * step;
      to = start + (hi + 1) * step;
    }
    current.mark?.remove();
    const mark = svgElement("g", { "pointer-events": "none" });
    mark.append(
      svgElement("rect", {
        x: from,
        y: top,
        width: to - from,
        height: bottom - top,
        class: "hm-brush",
      }),
      ...[from, to].map((x) =>
        svgElement("line", {
          x1: x,
          x2: x,
          y1: top,
          y2: bottom,
          class: "hm-brush-edge",
          "vector-effect": "non-scaling-stroke",
        }),
      ),
    );
    svg.insertBefore(mark, svg.firstChild);
    current.mark = mark;
    if (lo === hi) return;
    const label = svgElement("text", {
      y: top - 6,
      "text-anchor": "middle",
      class: "hm-brush-label",
    }) as SVGTextElement;
    label.textContent = zoomLabel(figure, lo, hi);
    mark.append(label);
    const half = label.getComputedTextLength() / 2;
    label.setAttribute("x", String(Math.max(left + half, Math.min(right - half, (from + to) / 2))));
  };

  const zoomBrush = () => {
    if (!brush || brush.anchor === brush.head) return clearBrush();
    const lo = Math.min(brush.anchor, brush.head);
    const hi = Math.max(brush.anchor, brush.head);
    clearBrush();
    hide();
    zoomTo(figure, lo, hi, life);
  };

  if (zooms) {
    figure.addEventListener(
      "pointerdown",
      (event) => {
        if (event.pointerType === "touch" || event.button !== 0) return;
        const svg = (event.target as Element).closest?.(
          "svg[data-hm-kind]",
        ) as SVGSVGElement | null;
        if (!svg) return;
        prepareZoom();
        clearBrush();
        const at = column(svg, event);
        brush = { svg, anchor: at, head: at };
        drag = { pointerId: event.pointerId, x: event.clientX, moved: false };
        svg.setPointerCapture(event.pointerId);
      },
      { signal },
    );
    figure.addEventListener(
      "pointermove",
      (event) => {
        if (!drag || !brush || event.pointerId !== drag.pointerId) return;
        if (!drag.moved && Math.abs(event.clientX - drag.x) < 4) return;
        drag.moved = true;
        figure.classList.add("hm-brushing");
        brush.head = column(brush.svg, event);
        drawBrush(brush);
      },
      { signal },
    );
    figure.addEventListener(
      "pointerup",
      (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const moved = drag.moved;
        drag = undefined;
        if (moved) zoomBrush();
        else clearBrush();
      },
      { signal },
    );
    for (const type of ["pointercancel", "lostpointercapture"]) {
      figure.addEventListener(
        type,
        () => {
          if (!drag) return;
          drag = undefined;
          clearBrush();
        },
        { signal },
      );
    }
    figure.addEventListener(
      "selectstart",
      (event) => {
        if (drag) event.preventDefault();
      },
      { signal },
    );
    figure.addEventListener(
      "dblclick",
      (event) => {
        if ((event.target as Element).closest?.("svg[data-hm-kind]")) resetZoom(figure, life);
      },
      { signal },
    );
  }

  const onPointer = (event: PointerEvent) => {
    if (event.type === "pointerleave" || event.type === "pointercancel") {
      if (event.pointerType !== "touch") hide();
      return;
    }
    const svg = (event.target as Element).closest?.("svg[data-hm-kind]") as SVGSVGElement | null;
    if (!svg) return hide();
    const index = pick(svg, event);
    if (index < 0) hide();
    else show(svg, index);
  };
  for (const type of ["pointermove", "pointerdown", "pointerleave", "pointercancel"]) {
    figure.addEventListener(type, onPointer as EventListener, { signal });
  }
  if (picks) {
    figure.addEventListener(
      "click",
      (event) => {
        const svg = (event.target as Element).closest?.(
          "svg[data-hm-kind]",
        ) as SVGSVGElement | null;
        if (!svg) return;
        const index = pick(svg, event as PointerEvent);
        if (index >= 0) picked(index);
      },
      { signal },
    );
  }
  window.addEventListener("beforeprint", () => hide(), { signal });
  figure.addEventListener(
    "hm-sync",
    (event) => {
      const index = (event as CustomEvent<number>).detail;
      const svg = [...figure.querySelectorAll<SVGSVGElement>("svg[data-hm-kind]")].find(
        (s) => s.getBoundingClientRect().width > 0,
      );
      if (index < 0 || !svg) hide(true);
      else show(svg, index, true);
    },
    { signal },
  );

  figure.addEventListener(
    "keydown",
    (event) => {
      const svg = (event.target as Element).closest?.("svg[data-hm-kind]") as SVGSVGElement | null;
      if (!svg || n === 0) return;
      const at = current?.svg === svg ? current.index : -1;
      const moves: Record<string, number> = {
        ArrowRight: at < 0 ? 0 : at + 1,
        ArrowDown: at < 0 ? 0 : at + 1,
        ArrowLeft: at < 0 ? n - 1 : at - 1,
        ArrowUp: at < 0 ? n - 1 : at - 1,
        Home: 0,
        End: n - 1,
      };
      if (picks && (event.key === "Enter" || event.key === " ") && current?.svg === svg) {
        event.preventDefault();
        return picked(current.index);
      }
      if (event.key === "Escape" && brush) {
        drag = undefined;
        return clearBrush();
      }
      if (event.key === "Escape" && current) return hide();
      if (event.key === "Escape") {
        resetZoom(figure, life);
        return;
      }
      if (event.key === "Enter" && brush?.svg === svg && brush.anchor !== brush.head) {
        event.preventDefault();
        return zoomBrush();
      }
      const next = moves[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const index = Math.max(0, Math.min(n - 1, next));
      show(svg, index);
      if (zooms && event.shiftKey) {
        if (brush?.svg !== svg) {
          prepareZoom();
          clearBrush();
          brush = { svg, anchor: at < 0 ? index : at, head: index };
        }
        brush.head = index;
        drawBrush(brush);
      } else if (brush) clearBrush();
      const lo = brush ? Math.min(brush.anchor, brush.head) : 0;
      const hi = brush ? Math.max(brush.anchor, brush.head) : 0;
      live.textContent = [
        chart.headers[index],
        ...(chart.status?.[index] ? [chart.status[index]] : []),
        ...chart.series
          .filter((s) => s.text[index] !== "")
          .map((s) => `${s.name ?? s.label} ${s.text[index]}${s.pct ? `, ${s.pct[index]}` : ""}`),
        ...(chart.total
          ? [
              `Total ${chart.total[index]}${chart.totalStatus?.[index] ? `, ${chart.totalStatus[index]}` : ""}`,
            ]
          : []),
        ...notesAt(chart, index).map(
          (note) => `${note.label}, ${note.when}${note.text ? `: ${note.text}` : ""}`,
        ),
        ...(lo < hi
          ? [`selected ${chart.headers[lo]} to ${chart.headers[hi]}, Enter zooms in`]
          : []),
        ...(picks && canPick(figure.dataset.hmPick ?? "", chart.keys?.[index], figure)
          ? ["Enter filters the page"]
          : []),
      ].join(", ");
    },
    { signal },
  );
  figure.addEventListener(
    "focusout",
    (event) => {
      if (!grid?.contains(event.relatedTarget as Node | null)) hide();
      if (!drag) clearBrush();
    },
    { signal },
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (current && !event.composedPath().includes(grid ?? figure)) hide(true);
    },
    { signal },
  );
}

export function selectGrain(card: Element, key: string): boolean {
  const buttons = [...card.querySelectorAll<HTMLButtonElement>(".hm-seg button")];
  if (!buttons.some((b) => b.dataset.hmGrain === key)) return false;
  for (const node of card.querySelectorAll<HTMLElement>("[data-hm-grain]:not(button)")) {
    node.hidden = node.dataset.hmGrain !== key;
  }
  checkButton(buttons, key);
  return true;
}

export function checkButton(buttons: HTMLButtonElement[], key: string): void {
  for (const b of buttons) {
    const on = b.dataset.hmGrain === key;
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
  }
}

export function segmented(
  group: HTMLElement,
  choose: (key: string) => void,
  signal: AbortSignal,
): void {
  const buttons = [...group.querySelectorAll<HTMLButtonElement>("button")];
  group.addEventListener(
    "click",
    (event) => {
      const key = (event.target as Element).closest("button")?.dataset.hmGrain;
      if (key !== undefined) choose(key);
    },
    { signal },
  );
  group.addEventListener(
    "keydown",
    (event) => {
      const step =
        event.key === "ArrowRight" || event.key === "ArrowDown"
          ? 1
          : event.key === "ArrowLeft" || event.key === "ArrowUp"
            ? -1
            : 0;
      if (step === 0) return;
      event.preventDefault();
      const at = buttons.findIndex((b) => b.getAttribute("aria-checked") === "true");
      const next = buttons[(at + step + buttons.length) % buttons.length];
      if (next?.dataset.hmGrain === undefined) return;
      choose(next.dataset.hmGrain);
      next.focus();
    },
    { signal },
  );
}

export interface Grains {
  page?: string;
  cards: Map<string, string>;
}

const grainStates = new WeakMap<Node, Grains>();

/** The grain choices of the document or shadow root a node is in: each one chooses on its own. */
export function grainsOf(node: Node): Grains {
  const root = node.getRootNode();
  const known = grainStates.get(root);
  if (known) return known;
  const fresh: Grains = { cards: new Map() };
  grainStates.set(root, fresh);
  return fresh;
}

export const cardKey = (card: Element) => card.getAttribute("aria-labelledby") ?? "";
export const METRIC = "metric.";
export const METRIC_KEY = "metric:";

const WIRED = {
  grains: "[data-hm-grains]",
  chart: "[data-hm-chart]",
  zoom: "section[data-hm-zoom]",
  map: "[data-hm-map]",
  cohort: "[data-hm-cohort]",
  heatmap: "[data-hm-heatmap]",
  table: "section.hm-table",
  wrap: ".hm-table-wrap",
  picks: "[data-hm-pick]",
  kpi: ".hm-kpi",
} as const;

type Wired = keyof typeof WIRED;

const owners = new WeakMap<Element, Partial<Record<Wired, AbortController>>>();

const within = (node: ParentNode, selector: string): HTMLElement[] => [
  ...(node instanceof HTMLElement && node.matches(selector) ? [node] : []),
  ...node.querySelectorAll<HTMLElement>(selector),
];

/** Removes what mount wired in node and inside it, so the elements can be dropped or mounted again. */
export function release(node: ParentNode): void {
  for (const element of within(node, Object.values(WIRED).join(",")))
    for (const owner of Object.values(owners.get(element) ?? {})) owner.abort();
}

/**
 * Wires the interactions of every block in root, a document, an open shadow root or an element in
 * one: tooltips, keyboard, picks, tables, maps and zoom. Each element is wired once, until the
 * returned function, release, or parent's abort removes it with everything it started; an element
 * taken out of its document without release is removed at the next print or press.
 */
export function mount(root: ParentNode, parent?: AbortSignal): () => void {
  if (parent?.aborted) return () => {};
  const controller = new AbortController();
  const { signal } = controller;
  parent?.addEventListener("abort", () => controller.abort(), { once: true, signal });
  const owner = root instanceof Node ? root.getRootNode() : root;
  if (owner instanceof Document || owner instanceof ShadowRoot) wireKpiAbout(owner, signal);
  const claim = (kind: Wired): [HTMLElement, AbortSignal][] =>
    within(root, WIRED[kind]).flatMap((element): [HTMLElement, AbortSignal][] => {
      const held = owners.get(element) ?? {};
      if (held[kind]?.signal.aborted === false) return [];
      const own = new AbortController();
      signal.addEventListener("abort", () => own.abort(), { once: true, signal: own.signal });
      const dropped = () => {
        if (!element.isConnected) own.abort();
      };
      for (const type of ["beforeprint", "pointerdown"])
        window.addEventListener(type, dropped, { capture: true, signal: own.signal });
      held[kind] = own;
      owners.set(element, held);
      return [[element, own.signal]];
    });
  const remount: Lifetime["remount"] = (next, replaced) => {
    release(replaced);
    mount(next, signal);
  };
  tagPicks(root);
  const grains = root instanceof Node ? grainsOf(root) : { cards: new Map<string, string>() };
  for (const [card, own] of claim("grains")) {
    if (grains.page !== undefined) selectGrain(card, grains.page);
    const chosen = grains.cards.get(cardKey(card));
    if (chosen !== undefined) selectGrain(card, chosen);
    const group = card.querySelector<HTMLElement>(".hm-seg");
    if (group) {
      const first = group.querySelector<HTMLElement>("button")?.dataset.hmGrain;
      segmented(
        group,
        (key) => {
          if (!selectGrain(card, key)) return;
          grains.cards.set(cardKey(card), key);
          const id = card.dataset.hmValues;
          if (id !== undefined && card.getRootNode() === document)
            writeParam(`${METRIC}${id}`, key === first ? undefined : key.slice(METRIC_KEY.length));
        },
        own,
      );
    }
  }
  for (const [figure, own] of claim("chart")) {
    const source = figure.querySelector(":scope > script[type='application/json']");
    if (!source?.textContent) continue;
    const chart = JSON.parse(source.textContent) as RuntimeChart;
    attach(figure, chart, own, remount);
    attachMarks(figure, chart.colors, own);
  }
  for (const [card, own] of claim("zoom")) attachZoom(card, { signal: own, remount });
  for (const [figure, own] of claim("map")) attachMap(figure, own);
  for (const [grid, own] of claim("cohort")) attachGrid(grid, "hm-co", "Retained", own);
  for (const [grid, own] of claim("heatmap")) {
    attachGrid(grid, "hm-hx", grid.dataset.hmM ?? "", own);
    const table = grid.querySelector<HTMLTableElement>("table.hm-hx-t");
    if (table) pinToViewport(table, own);
  }
  for (const [card, own] of claim("table")) wireTable(card, own);
  for (const [host, own] of claim("picks")) listenForPicks(host, own);
  for (const [kpi, own] of claim("kpi")) ownKpi(kpi, own);
  paintPicks(root);
  for (const [wrap, own] of claim("wrap")) {
    wrap.addEventListener(
      "keydown",
      (event) => {
        const step = event.key === "ArrowRight" ? 40 : event.key === "ArrowLeft" ? -40 : 0;
        if (step === 0) return;
        event.preventDefault();
        wrap.scrollLeft += step;
      },
      { signal: own },
    );
  }
  return () => controller.abort();
}
