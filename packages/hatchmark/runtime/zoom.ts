import type { TimeAxis } from "@hatchmark/render/compiler/dashboard-data.js";
import { formatSpan } from "@hatchmark/render/format.js";
import {
  bucketRange,
  parseZoom,
  type ZoomRange,
  zoomFits,
  zoomIndices,
  zoomSpan,
  zoomText,
} from "@hatchmark/render/zoom.js";
import { loadEngine, writeParam } from "./period-control.js";

/** The life of a mounted card: signal aborts when it is removed, and remount wires its replacement. */
export interface Lifetime {
  signal: AbortSignal;
  remount(next: HTMLElement, replaced: HTMLElement): void;
}

const PARAM = "zoom.";

interface Payload {
  block: {
    id: string;
    axis: TimeAxis;
    grains?: { selected: string; options: { key: string; axis: TimeAxis }[] };
  };
  data: { locale: string };
}

const zooms = new Map<string, ZoomRange>();
const turns = new Map<string, number>();
const payloads = new WeakMap<Element, Payload>();
let settled = false;
let live: HTMLElement | undefined;

const write = (id: string) => {
  const range = zooms.get(id);
  writeParam(`${PARAM}${id}`, range && zoomText(range));
};

/**
 * Reads the zoom of each chart from the query, as `zoom.<block id>=<first day>..<last day>`. Of
 * several values for one chart the last valid one counts, and the query keeps only that one.
 */
export function readZooms(params: URLSearchParams): void {
  for (const name of new Set(params.keys())) {
    if (!name.startsWith(PARAM)) continue;
    const values = params.getAll(name);
    const range = values
      .map(parseZoom)
      .filter((r) => r !== undefined)
      .at(-1);
    const id = name.slice(PARAM.length);
    if (range && id !== "") zooms.set(id, range);
    if (!range || id === "" || values.length > 1 || values[0] !== zoomText(range)) {
      writeParam(name, range && id !== "" ? zoomText(range) : undefined);
    }
  }
}

/**
 * Once the page has drawn the period and filters its address asks for, a zoom that no grain of its
 * chart can show is dropped, from then on too.
 */
export function settleZooms(): void {
  const grid = document.querySelector<HTMLElement>("main");
  const idle = () => !grid?.hasAttribute("aria-busy");
  const check = () =>
    setTimeout(() => {
      if (!idle()) return;
      watch.disconnect();
      if (!settled) settle();
    });
  const watch = new MutationObserver(() => {
    if (idle()) check();
  });
  if (grid) watch.observe(grid, { attributes: true, attributeFilter: ["aria-busy"] });
  if (idle()) check();
}

function settle(): void {
  settled = true;
  for (const card of document.querySelectorAll<HTMLElement>("section[data-hm-zoom]")) {
    const id = card.dataset.hmZoom ?? "";
    const range = zooms.get(id);
    const payload = range && payloadOf(card);
    if (!range || !payload || zoomFits(payload.block, range)) continue;
    zooms.delete(id);
    write(id);
  }
}

const engine = () => {
  const main = document.querySelector<HTMLElement>("main[data-hm-engine]");
  const src = main?.dataset.hmEngine;
  if (!main || !src) return undefined;
  return loadEngine(src, (main.dataset.hmGeo ?? "").split(" ").filter(Boolean));
};

function payloadOf(card: Element): Payload | undefined {
  const known = payloads.get(card);
  if (known) return known;
  const text = card.querySelector(":scope > script[data-hm-zoom]")?.textContent;
  if (!text) return undefined;
  const payload = JSON.parse(text) as Payload;
  payloads.set(card, payload);
  return payload;
}

function announce(text: string): void {
  if (!live) {
    live = document.createElement("p");
    live.className = "hm-sr";
    live.setAttribute("aria-live", "polite");
    document.body.append(live);
  }
  live.textContent = text;
}

const shownSvg = (root: Element) =>
  [...root.querySelectorAll<SVGSVGElement>("svg[data-hm-kind]")].find(
    (svg) => svg.getClientRects().length > 0,
  );

function axisOf(payload: Payload, grain: string | undefined): TimeAxis | undefined {
  const { block } = payload;
  return grain === undefined
    ? block.axis
    : block.grains?.options.find((o) => o.key === grain)?.axis;
}

const grainOf = (element: Element) =>
  element.closest<HTMLElement>(".hm-grain-panel")?.dataset.hmGrain ??
  element.querySelector<HTMLElement>(".hm-grain-panel:not([hidden])")?.dataset.hmGrain;

/** The span the card shows for a range in the grain on screen, as its subtitle names it. */
function spanOf(card: Element, payload: Payload, range: ZoomRange | undefined): string {
  const axis = axisOf(payload, grainOf(card)) ?? payload.block.axis;
  const at = range && zoomIndices(axis, range);
  const span = at ? zoomSpan(bucketRange(axis, at[0], at[1])) : axis.window;
  return formatSpan(span, payload.data.locale);
}

async function draw(
  card: HTMLElement,
  life: Lifetime,
  range: ZoomRange | undefined,
  said?: string,
): Promise<void> {
  const payload = payloadOf(card);
  const loading = engine();
  if (!payload || !loading || life.signal.aborted) return;
  const id = payload.block.id;
  const turn = (turns.get(id) ?? 0) + 1;
  turns.set(id, turn);
  let html: string;
  try {
    const renderer = await loading;
    if (life.signal.aborted) return;
    html = renderer.zoom(payload, range && zoomText(range));
  } catch {
    if (said !== undefined && !life.signal.aborted) announce("The zoom could not load");
    return;
  }
  if (turns.get(id) !== turn || !card.isConnected || life.signal.aborted) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const next = template.content.firstElementChild as HTMLElement | null;
  if (!next) return;
  if (range) zooms.set(id, range);
  else zooms.delete(id);
  write(id);
  const active = (card.getRootNode() as Document | ShadowRoot).activeElement;
  const inside = card.contains(active);
  const focused = active?.closest<HTMLElement>("[data-hm-chart]");
  const chart = focused && inside ? focused.dataset.hmChart : undefined;
  next.dataset.hmZoomed = range ? zoomText(range) : "";
  card.replaceWith(next);
  life.remount(next, card);
  if (chart !== undefined) {
    const figure = [...next.querySelectorAll<HTMLElement>("[data-hm-chart]")].find(
      (f) => f.dataset.hmChart === chart && f.getClientRects().length > 0,
    );
    if (figure) shownSvg(figure)?.focus();
  } else if (inside) shownSvg(next)?.focus();
  if (said !== undefined) announce(`${said} ${spanOf(next, payload, range)}`);
}

function resetButton(card: HTMLElement, life: Lifetime): void {
  const head = card.querySelector(".hm-card-head");
  if (!head) return;
  let line = head.querySelector("p");
  if (!line) {
    line = document.createElement("p");
    (head.querySelector(".hm-card-titles") ?? head).append(line);
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hm-zoom-reset";
  button.textContent = "Reset zoom";
  button.addEventListener("click", () => void draw(card, life, undefined, "Showing"), {
    signal: life.signal,
  });
  const action = document.createElement("span");
  action.className = "hm-zoom-act";
  action.append(" \u00B7 ", button);
  line.append(action);
  life.signal.addEventListener("abort", () => action.remove(), { once: true });
}

/** Shows every bucket of the chart's card again; false when the card was not zoomed. */
export function resetZoom(figure: HTMLElement, life: Lifetime): boolean {
  const card = figure.closest<HTMLElement>("[data-hm-zoom]");
  if (!card || !zooms.has(card.dataset.hmZoom ?? "")) return false;
  void draw(card, life, undefined, "Showing");
  return true;
}

/** Wires a time chart's card: draws it over its zoom when one is set, and offers a reset. */
export function attachZoom(card: HTMLElement, life: Lifetime): void {
  const id = card.dataset.hmZoom ?? "";
  const range = zooms.get(id);
  const wanted = range ? zoomText(range) : "";
  if ((card.dataset.hmZoomed ?? "") === wanted) {
    if (range) resetButton(card, life);
    return;
  }
  const payload = payloadOf(card);
  if (!range || !payload) return;
  if (zoomFits(payload.block, range)) {
    void draw(card, life, range);
    return;
  }
  if (!settled) return;
  zooms.delete(id);
  write(id);
}

/** Loads the renderer ahead of a zoom, while the reader is still choosing the range. */
export function prepareZoom(): void {
  engine()?.catch(() => {});
}

function choice(figure: HTMLElement, first: number, last: number) {
  const card = figure.closest<HTMLElement>("[data-hm-zoom]");
  const payload = card && payloadOf(card);
  if (!card || !payload) return undefined;
  const axis = axisOf(payload, grainOf(figure));
  if (!axis) return undefined;
  const current = parseZoom(card.dataset.hmZoomed ?? "");
  const offset = (current && zoomIndices(axis, current)?.[0]) ?? 0;
  const range = bucketRange(axis, offset + first, offset + last);
  return zoomIndices(axis, range) === undefined ? undefined : { card, payload, range };
}

/**
 * Zooms the card holding a chart to the buckets first to last as that chart shows them. A range
 * that keeps every bucket, or fewer than two, changes nothing.
 */
export function zoomTo(figure: HTMLElement, first: number, last: number, life: Lifetime): void {
  const chosen = choice(figure, first, last);
  if (chosen) void draw(chosen.card, life, chosen.range, "Zoomed to");
}

/** The days the buckets first to last of a chart cover, as its subtitle would name them. */
export function zoomLabel(figure: HTMLElement, first: number, last: number): string {
  const chosen = choice(figure, first, last);
  return chosen ? formatSpan(zoomSpan(chosen.range), chosen.payload.data.locale) : "";
}
