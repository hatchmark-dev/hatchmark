import type { TimeAxis } from "../src/compiler/dashboard-data.js";
import { formatSpan } from "../src/render/format.js";
import {
  bucketRange,
  parseZoom,
  type ZoomRange,
  zoomIndices,
  zoomText,
} from "../src/render/zoom.js";
import { loadEngine, writeParam } from "./period-control.js";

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

/** Reads the zoom of each chart from the query, as `zoom.<block id>=<first day>..<last day>`. */
export function readZooms(params: URLSearchParams): void {
  for (const [name, value] of params) {
    if (!name.startsWith(PARAM)) continue;
    const range = parseZoom(value);
    const id = name.slice(PARAM.length);
    if (range && id !== "") zooms.set(id, range);
    else writeParam(name, undefined);
  }
}

/** Zooms found later than the first mount that no longer fit their chart are dropped. */
export function settleZooms(): void {
  settled = true;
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

const shownSvg = (card: Element) =>
  [...card.querySelectorAll<SVGSVGElement>("svg[data-hm-kind]")].find(
    (svg) => svg.getClientRects().length > 0,
  );

async function draw(card: HTMLElement, mount: (root: ParentNode) => void, said?: string) {
  const payload = payloadOf(card);
  const loading = engine();
  if (!payload || !loading) return;
  const id = payload.block.id;
  const turn = (turns.get(id) ?? 0) + 1;
  turns.set(id, turn);
  const range = zooms.get(id);
  const focused = card.contains(document.activeElement);
  const { html, span } = (await loading).zoom(payload, range && zoomText(range));
  if (turns.get(id) !== turn || !card.isConnected) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const next = template.content.firstElementChild as HTMLElement | null;
  if (!next) return;
  next.dataset.hmZoomed = range ? zoomText(range) : "";
  card.replaceWith(next);
  mount(next);
  if (focused) shownSvg(next)?.focus();
  if (said !== undefined) announce(`${said} ${span}`);
}

function reset(card: HTMLElement, mount: (root: ParentNode) => void): boolean {
  const id = payloadOf(card)?.block.id;
  if (id === undefined || !zooms.has(id)) return false;
  zooms.delete(id);
  write(id);
  void draw(card, mount, "Showing");
  return true;
}

function resetButton(card: HTMLElement, mount: (root: ParentNode) => void): void {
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
  button.addEventListener("click", () => reset(card, mount));
  const action = document.createElement("span");
  action.className = "hm-zoom-act";
  action.append(" \u00B7 ", button);
  line.append(action);
}

/** Shows every bucket of the chart's card again; false when the card was not zoomed. */
export function resetZoom(figure: HTMLElement, mount: (root: ParentNode) => void): boolean {
  const card = figure.closest<HTMLElement>("[data-hm-zoom]");
  return card !== null && reset(card, mount);
}

/** Wires a time chart's card: draws it over its zoom when one is set, and offers a reset. */
export function attachZoom(card: HTMLElement, mount: (root: ParentNode) => void): void {
  const payload = payloadOf(card);
  if (!payload) return;
  const id = payload.block.id;
  const range = zooms.get(id);
  const wanted = range ? zoomText(range) : "";
  if ((card.dataset.hmZoomed ?? "") === wanted) {
    if (range) resetButton(card, mount);
    return;
  }
  if (range && zoomIndices(payload.block.axis, range) === undefined) {
    if (!settled) return;
    zooms.delete(id);
    write(id);
    return;
  }
  void draw(card, mount);
}

/** Loads the renderer ahead of a zoom, while the reader is still choosing the range. */
export function prepareZoom(): void {
  engine()?.catch(() => {});
}

/**
 * Zooms the card holding a chart to the buckets first to last as that chart shows them. A range
 * that keeps every bucket, or fewer than two, changes nothing.
 */
export function zoomTo(
  figure: HTMLElement,
  first: number,
  last: number,
  mount: (root: ParentNode) => void,
): void {
  const chosen = choice(figure, first, last);
  if (!chosen) return;
  zooms.set(chosen.payload.block.id, chosen.range);
  write(chosen.payload.block.id);
  void draw(chosen.card, mount, "Zoomed to");
}

/** The days the buckets first to last of a chart cover, as its subtitle would name them. */
export function zoomSpan(figure: HTMLElement, first: number, last: number): string {
  const chosen = choice(figure, first, last);
  if (!chosen) return "";
  const { from, to } = chosen.range;
  const end = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return formatSpan({ start: from, end }, chosen.payload.data.locale);
}

function choice(figure: HTMLElement, first: number, last: number) {
  const card = figure.closest<HTMLElement>("[data-hm-zoom]");
  const payload = card && payloadOf(card);
  if (!card || !payload) return undefined;
  const { block } = payload;
  const grain = figure.closest<HTMLElement>(".hm-grain-panel")?.dataset.hmGrain;
  const axis = grain ? block.grains?.options.find((o) => o.key === grain)?.axis : block.axis;
  if (!axis) return undefined;
  const current = zooms.get(block.id);
  const offset = (current && zoomIndices(axis, current)?.[0]) ?? 0;
  const range = bucketRange(axis, offset + first, offset + last);
  return zoomIndices(axis, range) === undefined ? undefined : { card, payload, range };
}
