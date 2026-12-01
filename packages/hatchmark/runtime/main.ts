// WebKit does not scroll a focused, clipped table with the arrow keys, so the runtime does. The KPI
// tooltip is position:fixed so the strip's overflow does not clip it, and .hm-root's container-type
// makes .hm-root its containing block.

import { pickHasRows } from "../src/compiler/pick-rows.js";
import { attachCohort } from "./cohort.js";
import { mountFind } from "./find.js";
import { wireKpiAbout } from "./kpi-about.js";
import { attachMap } from "./map.js";
import { attachMarks, scatterPoints } from "./marks.js";
import { mountNav } from "./nav.js";
import { linkPages } from "./pages.js";
import {
  loadEngine,
  mountPeriod,
  type PeriodView,
  writeBareParam,
  writeParam,
  writeParams,
} from "./period-control.js";
import {
  canPick,
  crossKey,
  currentPick,
  type Pick,
  type PickColumn,
  paintPicks,
  setPick,
  tagPicks,
  wirePicks,
} from "./picks.js";
import { mountSelect, type SelectHandle } from "./select.js";
import { wireTable } from "./table.js";
import {
  attachZoom,
  prepareZoom,
  readZooms,
  resetZoom,
  settleZooms,
  zoomLabel,
  zoomTo,
} from "./zoom.js";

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

function attach(figure: HTMLElement, chart: RuntimeChart): void {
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
    zoomTo(figure, lo, hi, mount);
  };

  if (zooms) {
    figure.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "touch" || event.button !== 0) return;
      const svg = (event.target as Element).closest?.("svg[data-hm-kind]") as SVGSVGElement | null;
      if (!svg) return;
      prepareZoom();
      clearBrush();
      const at = column(svg, event);
      brush = { svg, anchor: at, head: at };
      drag = { pointerId: event.pointerId, x: event.clientX, moved: false };
      svg.setPointerCapture(event.pointerId);
    });
    figure.addEventListener("pointermove", (event) => {
      if (!drag || !brush || event.pointerId !== drag.pointerId) return;
      if (!drag.moved && Math.abs(event.clientX - drag.x) < 4) return;
      drag.moved = true;
      figure.classList.add("hm-brushing");
      brush.head = column(brush.svg, event);
      drawBrush(brush);
    });
    figure.addEventListener("pointerup", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const moved = drag.moved;
      drag = undefined;
      if (moved) zoomBrush();
      else clearBrush();
    });
    for (const type of ["pointercancel", "lostpointercapture"]) {
      figure.addEventListener(type, () => {
        if (!drag) return;
        drag = undefined;
        clearBrush();
      });
    }
    figure.addEventListener("selectstart", (event) => {
      if (drag) event.preventDefault();
    });
    figure.addEventListener("dblclick", (event) => {
      if ((event.target as Element).closest?.("svg[data-hm-kind]")) resetZoom(figure, mount);
    });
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
    figure.addEventListener(type, onPointer as EventListener);
  }
  if (picks) {
    figure.addEventListener("click", (event) => {
      const svg = (event.target as Element).closest?.("svg[data-hm-kind]") as SVGSVGElement | null;
      if (!svg) return;
      const index = pick(svg, event as PointerEvent);
      if (index >= 0) picked(index);
    });
  }
  window.addEventListener("beforeprint", () => hide());
  figure.addEventListener("hm-sync", (event) => {
    const index = (event as CustomEvent<number>).detail;
    const svg = [...figure.querySelectorAll<SVGSVGElement>("svg[data-hm-kind]")].find(
      (s) => s.getBoundingClientRect().width > 0,
    );
    if (index < 0 || !svg) hide(true);
    else show(svg, index, true);
  });

  figure.addEventListener("keydown", (event) => {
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
      resetZoom(figure, mount);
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
      ...(lo < hi ? [`selected ${chart.headers[lo]} to ${chart.headers[hi]}, Enter zooms in`] : []),
      ...(picks && canPick(figure.dataset.hmPick ?? "", chart.keys?.[index])
        ? ["Enter filters the page"]
        : []),
    ].join(", ");
  });
  figure.addEventListener("focusout", (event) => {
    if (!grid?.contains(event.relatedTarget as Node | null)) hide();
    if (!drag) clearBrush();
  });
  document.addEventListener("pointerdown", (event) => {
    if (current && !(grid ?? figure).contains(event.target as Node)) hide(true);
  });
}

function selectGrain(card: Element, key: string): boolean {
  const buttons = [...card.querySelectorAll<HTMLButtonElement>(".hm-seg button")];
  if (!buttons.some((b) => b.dataset.hmGrain === key)) return false;
  for (const node of card.querySelectorAll<HTMLElement>("[data-hm-grain]:not(button)")) {
    node.hidden = node.dataset.hmGrain !== key;
  }
  checkButton(buttons, key);
  return true;
}

function checkButton(buttons: HTMLButtonElement[], key: string): void {
  for (const b of buttons) {
    const on = b.dataset.hmGrain === key;
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
  }
}

function segmented(group: HTMLElement, choose: (key: string) => void): void {
  const buttons = [...group.querySelectorAll<HTMLButtonElement>("button")];
  group.addEventListener("click", (event) => {
    const key = (event.target as Element).closest("button")?.dataset.hmGrain;
    if (key !== undefined) choose(key);
  });
  group.addEventListener("keydown", (event) => {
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
  });
}

const grains: { page?: string; cards: Map<string, string> } = { cards: new Map() };
const cardKey = (card: Element) => card.getAttribute("aria-labelledby") ?? "";
const METRIC = "metric.";
const METRIC_KEY = "metric:";

/**
 * Reads the metric each switching map shows from the query, as `metric.<block id>=<metric>`. Of
 * several values for one map the last one it offers counts, and the query keeps only that one.
 */
function readMetrics(params: URLSearchParams): void {
  const cards = [...document.querySelectorAll<HTMLElement>("[data-hm-values]")];
  for (const card of cards) grains.cards.delete(cardKey(card));
  for (const name of new Set(params.keys())) {
    if (!name.startsWith(METRIC)) continue;
    const card = cards.find((c) => c.dataset.hmValues === name.slice(METRIC.length));
    const keys = [...(card?.querySelectorAll<HTMLElement>(".hm-seg button") ?? [])].map(
      (b) => b.dataset.hmGrain,
    );
    const values = params.getAll(name);
    const metric = values.findLast((v) => keys.includes(`${METRIC_KEY}${v}`));
    if (card && metric !== undefined) grains.cards.set(cardKey(card), `${METRIC_KEY}${metric}`);
    const kept = metric === undefined || keys[0] === `${METRIC_KEY}${metric}` ? undefined : metric;
    if (kept === undefined || values.length > 1) writeParam(name, kept);
  }
}

function followMetrics(): void {
  readMetrics(new URLSearchParams(location.search));
  for (const card of document.querySelectorAll<HTMLElement>("[data-hm-values]")) {
    const first = card.querySelector<HTMLElement>(".hm-seg button")?.dataset.hmGrain;
    const key = grains.cards.get(cardKey(card)) ?? first;
    if (key !== undefined) selectGrain(card, key);
  }
}

function mount(root: ParentNode): void {
  tagPicks(root);
  const all = (selector: string): HTMLElement[] => [
    ...(root instanceof HTMLElement && root.matches(selector) ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(selector),
  ];
  for (const card of all("[data-hm-grains]")) {
    if (grains.page !== undefined) selectGrain(card, grains.page);
    const own = grains.cards.get(cardKey(card));
    if (own !== undefined) selectGrain(card, own);
    const group = card.querySelector<HTMLElement>(".hm-seg");
    if (group) {
      const first = group.querySelector<HTMLElement>("button")?.dataset.hmGrain;
      segmented(group, (key) => {
        if (!selectGrain(card, key)) return;
        grains.cards.set(cardKey(card), key);
        const id = card.dataset.hmValues;
        if (id !== undefined)
          writeParam(`${METRIC}${id}`, key === first ? undefined : key.slice(METRIC_KEY.length));
      });
    }
  }
  for (const figure of all("[data-hm-chart]")) {
    const source = figure.querySelector(":scope > script[type='application/json']");
    if (!source?.textContent) continue;
    const chart = JSON.parse(source.textContent) as RuntimeChart;
    attach(figure, chart);
    attachMarks(figure, chart.colors);
  }
  for (const card of all("section[data-hm-zoom]")) attachZoom(card, mount);
  for (const figure of all("[data-hm-map]")) attachMap(figure);
  for (const grid of all("[data-hm-cohort]")) attachCohort(grid);
  for (const card of all("section.hm-table")) wireTable(card);
  paintPicks(root);
  for (const wrap of all(".hm-table-wrap")) {
    wrap.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowRight" ? 40 : event.key === "ArrowLeft" ? -40 : 0;
      if (step === 0) return;
      event.preventDefault();
      wrap.scrollLeft += step;
    });
  }
}

let redrawn: ((picks: NonNullable<PeriodView["picks"]>) => void) | undefined;

function redraw(view: PeriodView): void {
  const grid = document.querySelector<HTMLElement>("main");
  if (!grid) return;
  grid.innerHTML = view.blocks;
  mount(grid);
  if (view.picks) redrawn?.(view.picks);
  const caption = document.querySelector("[data-hm-caption]");
  if (caption) caption.textContent = view.caption;
  const note = document.querySelector<HTMLElement>("[data-hm-period-note]");
  if (note) {
    const names = view.presetOnly;
    note.textContent =
      names.length === 0
        ? ""
        : `${names.join(", ")} ${names.length === 1 ? "needs" : "need"} a preset: a custom range adds up daily totals, which distinct counts and medians cannot be built from.`;
    note.hidden = names.length === 0;
  }
}

function start(): void {
  const cards = () => [...document.querySelectorAll<HTMLElement>("[data-hm-grains]")];
  const params = new URLSearchParams(location.search);
  for (const group of document.querySelectorAll<HTMLElement>("[data-hm-grain-filter]")) {
    const id = group.dataset.hmGrainFilter ?? "grain";
    const buttons = [...group.querySelectorAll<HTMLButtonElement>("button")];
    const initial = buttons.find((b) => b.getAttribute("aria-checked") === "true")?.dataset.hmGrain;
    const choose = (key: string) => {
      if (!buttons.some((b) => b.dataset.hmGrain === key)) return;
      checkButton(buttons, key);
      grains.page = key;
      for (const card of cards()) if (selectGrain(card, key)) grains.cards.delete(cardKey(card));
      writeParam(id, key === initial ? undefined : key);
    };
    segmented(group, choose);
    const requested = params.get(id);
    if (requested !== null) {
      if (buttons.some((b) => b.dataset.hmGrain === requested)) choose(requested);
      else writeParam(id, undefined);
    }
  }
  wireKpiAbout();
  readZooms(params);
  readMetrics(params);
  addEventListener("popstate", followMetrics);
  mount(document);
  mountNav(document);
  mountFind(document);
  for (const root of document.querySelectorAll<HTMLElement>("[data-hm-period]")) {
    refreshers.push(mountPeriod(root, redraw));
  }
  mountStates(params);
  settleZooms();
}

interface RuntimeState {
  data: { blocks: { id: string }[]; periodFilter?: { selected: string } };
  periods?: { presets: Record<string, { blocks: { id: string }[] }>; custom?: unknown };
}

interface PickState {
  blocks: Record<string, { id: string }[]>;
  custom?: Record<string, unknown>;
}

type Entries = Record<string, unknown>;

/** A pick's full state: its combination's state with the blocks the pick changes put in. */
function pickedState(base: RuntimeState, pick: PickState): RuntimeState {
  const merge = <T extends { blocks: { id: string }[] }>(
    view: T,
    own: { id: string }[] = [],
  ): T => ({
    ...view,
    blocks: view.blocks.map((block) => own.find((b) => b.id === block.id) ?? block),
  });
  const shown = base.data.periodFilter?.selected;
  const first = pick.blocks[""] ?? (shown === undefined ? undefined : pick.blocks[shown]);
  if (base.periods === undefined) return { data: merge(base.data, first) };
  const { custom: _, ...periods } = base.periods;
  const own = pick.custom;
  const shared = base.periods.custom as Entries | undefined;
  const custom =
    own === undefined
      ? undefined
      : shared === undefined
        ? own
        : {
            ...shared,
            ...own,
            cubes: { ...(shared.cubes as Entries), ...(own.cubes as Entries | undefined) },
          };
  return {
    data: merge(base.data, first),
    periods: {
      ...periods,
      presets: Object.fromEntries(
        Object.entries(base.periods.presets).map(([key, view]) => [
          key,
          merge(view, pick.blocks[key]),
        ]),
      ),
      ...(custom === undefined ? {} : { custom }),
    },
  };
}

function mountStates(params: URLSearchParams): void {
  const script = document.querySelector<HTMLElement>("script[data-hm-segments]");
  const payload = script?.textContent;
  if (!script || !payload) return;
  type Payload = {
    states: Record<string, { data: unknown; periods?: unknown }>;
    selects?: {
      id: string;
      options: { key: string; value: string | number | boolean }[];
      blanks?: true;
    }[];
    combine?: { selects: string[]; bases: Record<string, unknown> };
    crossfilter?: PickColumn[];
    picks?: Record<string, PickState>;
  };
  let parsed: Payload = JSON.parse(payload);
  let { states, combine } = parsed;
  const columns = parsed.crossfilter ?? [];
  const group = document.querySelector<HTMLElement>("[data-hm-segment-filter]");
  const segmentId = group?.dataset.hmSegmentFilter ?? "segments";
  const buttons = [...(group?.querySelectorAll<HTMLButtonElement>("[data-hm-segment]") ?? [])];
  const selects: SelectHandle[] = [];
  const segmentKey = () =>
    buttons
      .filter((b) => b.getAttribute("aria-pressed") === "true")
      .map((b) => b.dataset.hmSegment)
      .join(",");
  const headerKey = () =>
    selects.length === 0
      ? segmentKey()
      : JSON.stringify([...selects.map((s) => s.keys()), segmentKey()]);
  const withPick = (state: string, pick: Pick | undefined) =>
    pick === undefined ? state : crossKey(state, pick);
  const key = () => withPick(headerKey(), currentPick());
  const combined = (select: SelectHandle) => combine?.selects.includes(select.id) === true;
  const baseKey = () =>
    JSON.stringify([...selects.map((s) => (combined(s) ? [] : s.keys())), segmentKey()]);
  const has = (pick: Pick) => parsed.picks?.[crossKey(headerKey(), pick)] !== undefined;
  const reachable = () => {
    const pick = currentPick();
    if (pick !== undefined) return has(pick);
    return states[headerKey()] !== undefined || combine?.bases[baseKey()] !== undefined;
  };
  const keepPick = () => {
    const pick = currentPick();
    if (pick === undefined || has(pick)) return "";
    setPick(undefined);
    const label = columns.find((c) => c.id === pick.id)?.label ?? pick.id;
    return `, ${label} ${pick.key} cleared: no data for it under these filters`;
  };
  redrawn = (shown) => {
    const pick = currentPick();
    if (pick === undefined) return;
    if (pickHasRows(shown, pick) !== false) return;
    setPick(undefined);
    const label = columns.find((c) => c.id === pick.id)?.label ?? pick.id;
    void show(`${label} ${pick.key} cleared: no data for it in this range`);
  };
  const stateOf = async (chosen: string) => {
    const picked = parsed.picks?.[chosen];
    if (picked !== undefined) {
      const [header = ""] = JSON.parse(chosen) as string[];
      const base = states[header] as RuntimeState | undefined;
      return base === undefined ? undefined : pickedState(base, picked);
    }
    const built = states[chosen];
    const src = script.dataset.hmEngine;
    if (built !== undefined || combine === undefined || !src) return built;
    const geo = (script.dataset.hmGeo ?? "").split(" ").filter(Boolean);
    const options = (id: string) => parsed.selects?.find((s) => s.id === id)?.options ?? [];
    const base = baseKey();
    const on = selects.filter(combined).map((s) => [s.id, s.keys()] as const);
    const values = on.map(([id, keys]) => [
      id,
      options(id)
        .filter((o) => keys.includes(o.key))
        .map((o) => o.value),
    ]);
    const state = (await loadEngine(src, geo)).combine(
      combine,
      base,
      Object.fromEntries(on),
      Object.fromEntries(values),
    );
    if (state !== undefined) states[chosen] = state;
    return state;
  };
  const periods = document.querySelector("script[data-hm-periods]");
  const ranges: Record<string, string> = JSON.parse(
    document.querySelector("script[data-hm-ranges]")?.textContent ?? "{}",
  );
  const live = document.createElement("p");
  live.className = "hm-sr";
  live.setAttribute("aria-live", "polite");
  (group ?? document.querySelector(".hm-header-side") ?? document.body).append(live);
  let initialSegments = "";
  const initialSelects = new Map<string, string[]>();
  const hasEmpty = (id: string) =>
    parsed.selects?.find((s) => s.id === id)?.options.some((o) => o.key === "") === true;
  const writeSelect = (select: SelectHandle) => {
    const chosen = select.keys();
    const initial = initialSelects.get(select.id) ?? [];
    const same = chosen.length === initial.length && chosen.every((k, i) => k === initial[i]);
    if (!same && chosen.length === 0 && hasEmpty(select.id)) writeBareParam(select.id);
    else writeParams(select.id, same ? undefined : chosen.length === 0 ? [""] : chosen);
  };
  const show = async (announce: string | undefined) => {
    const chosen = key();
    const grid = document.querySelector<HTMLElement>("main");
    if (states[chosen] === undefined) grid?.setAttribute("aria-busy", "true");
    const state = await stateOf(chosen).finally(() => {
      if (key() === chosen) grid?.removeAttribute("aria-busy");
    });
    if (state === undefined || key() !== chosen) return;
    if (buttons.length > 0) {
      const segments = segmentKey();
      writeParam(segmentId, segments === initialSegments ? undefined : segments);
    }
    for (const select of selects) writeSelect(select);
    const pick = currentPick();
    for (const column of columns)
      writeParam(column.id, pick?.id === column.id ? pick.key : undefined);
    if (periods && state.periods !== undefined) {
      periods.textContent = JSON.stringify(state.periods);
      for (const again of refreshers) again(true);
    } else {
      const src = script.dataset.hmEngine;
      if (!src) return;
      grid?.setAttribute("aria-busy", "true");
      try {
        const geo = (script.dataset.hmGeo ?? "").split(" ").filter(Boolean);
        const view = (await loadEngine(src, geo)).render(state.data, ranges);
        redraw({ key: chosen, name: "", nameIsDates: false, presetOnly: [], ...view });
      } finally {
        grid?.removeAttribute("aria-busy");
      }
    }
    if (announce !== undefined) live.textContent = announce;
  };
  const segmentsAnnouncement = () => {
    const on = buttons.filter((b) => b.getAttribute("aria-pressed") === "true");
    return on.length === 0
      ? "Showing all rows"
      : `Showing ${on.map((b) => b.textContent).join(" and ")}`;
  };
  for (const root of document.querySelectorAll<HTMLElement>("[data-hm-select]")) {
    const id = root.dataset.hmSelect;
    const choices = parsed.selects?.find((s) => s.id === id);
    const keys = choices?.options.map((o) => o.key);
    const select: SelectHandle | undefined = mountSelect(
      root,
      keys,
      choices?.blanks !== true,
      () => {
        if (select === undefined) return false;
        const pick = currentPick();
        const cleared = keepPick();
        if (!reachable()) {
          setPick(pick);
          return false;
        }
        void show(`${select.label}: ${select.text()}${cleared}`);
        return true;
      },
    );
    if (select) {
      selects.push(select);
      initialSelects.set(select.id, select.keys());
    }
  }
  initialSegments = segmentKey();
  const initial = key();
  for (const button of buttons) {
    button.addEventListener("click", () => {
      button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
      const cleared = keepPick();
      void show(`${segmentsAnnouncement()}${cleared}`);
    });
  }
  wirePicks({
    columns,
    has,
    choose(pick, text) {
      setPick(pick);
      void show(text);
    },
  });
  let loaded = payload;
  refreshers.push(() => {
    const next = script.textContent;
    if (!next || next === loaded) return;
    loaded = next;
    parsed = JSON.parse(next);
    ({ states, combine } = parsed);
    const nextColumns = parsed.crossfilter ?? [];
    for (const column of columns)
      if (!nextColumns.some((c) => c.id === column.id)) writeParam(column.id, undefined);
    columns.splice(0, columns.length, ...nextColumns);
    const cleared = keepPick() !== "";
    if (cleared || key() !== initial) void show(undefined);
    else paintPicks(document);
  });
  let requestedAny = false;
  const requested = buttons.length > 0 ? params.get(segmentId) : null;
  if (requested !== null) {
    const names = requested === "" ? [] : requested.split(",");
    if (names.every((n) => buttons.some((b) => b.dataset.hmSegment === n))) {
      for (const b of buttons) {
        b.setAttribute("aria-pressed", String(names.includes(b.dataset.hmSegment ?? "")));
      }
      requestedAny = true;
    } else {
      writeParam(segmentId, undefined);
    }
  }
  const bare = location.search.slice(1).split("&");
  for (const select of selects) {
    const wanted = params.getAll(select.id);
    if (wanted.length === 0) continue;
    const all =
      bare.includes(encodeURIComponent(select.id)) ||
      (wanted.length === 1 && wanted[0] === "" && !hasEmpty(select.id));
    const keys = all ? [] : wanted;
    if (select.set(keys)) requestedAny = true;
    else writeParams(select.id, undefined);
  }
  for (const column of columns) {
    const wanted = params.get(column.id);
    if (wanted === null) continue;
    const pick = { id: column.id, key: wanted };
    if (currentPick() === undefined && has(pick)) {
      setPick(pick);
      requestedAny = true;
    } else writeParam(column.id, undefined);
  }
  if (!requestedAny) {
    paintPicks(document);
    return;
  }
  if (key() !== initial) void show(undefined);
  else {
    if (buttons.length > 0) writeParam(segmentId, undefined);
    for (const select of selects) writeParams(select.id, undefined);
    paintPicks(document);
  }
}

const refreshers: ((force?: boolean) => void)[] = [];

function refresh(): void {
  for (const again of refreshers) again();
}

declare global {
  interface Window {
    hatchmark?: { mount(root: ParentNode): void; refresh(): void };
  }
}

window.hatchmark = { mount, refresh };
start();
linkPages();
