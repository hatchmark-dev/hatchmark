export interface PickColumn {
  id: string;
  label: string;
  blocks: string[];
  options: { key: string }[];
}

export interface Pick {
  id: string;
  key: string;
}

interface Wiring {
  columns: PickColumn[];
  /** Whether the page has a state for this pick under the header filters as they are. */
  has(pick: Pick): boolean;
  /** Shows the page with this pick, or with none, and announces text. */
  choose(pick: Pick | undefined, text: string): void;
}

type PickRoot = Document | ShadowRoot;

interface PickContext {
  wiring?: Wiring;
  current?: Pick | undefined;
  refocus?:
    | (Pick & { used?: string | undefined; from?: string | undefined; held: Element | null })
    | undefined;
  pickedIn?: string | undefined;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const contexts = new WeakMap<Node, PickContext>();

/** The picks of the document or shadow root a node is in: each one picks on its own. */
function contextOf(node: Node): PickContext {
  const root = node.getRootNode();
  const known = contexts.get(root);
  if (known) return known;
  const fresh: PickContext = {};
  contexts.set(root, fresh);
  return fresh;
}

export const crossKey = (state: string, pick: Pick): string =>
  JSON.stringify([state, pick.id, pick.key]);

export function currentPick(root: PickRoot = document): Pick | undefined {
  return contextOf(root).current;
}

/** Whether Enter on this category of a block picks it or clears its pick. */
export function canPick(id: string, key: string | null | undefined, from: Node): boolean {
  if (key === null || key === undefined || key === "") return false;
  const { current, wiring } = contextOf(from);
  return (current?.id === id && current.key === key) || wiring?.has({ id, key }) === true;
}

const focused = () => document.activeElement !== null && document.activeElement !== document.body;

export function setPick(pick: Pick | undefined, root: PickRoot = document): void {
  const context = contextOf(root);
  context.current = pick;
  const slot = root.querySelector<HTMLElement>("[data-hm-picks]");
  if (!slot) return;
  const column = context.wiring?.columns.find((c) => c.id === pick?.id);
  if (pick === undefined || column === undefined) {
    slot.hidden = true;
    slot.replaceChildren();
    return;
  }
  const text = document.createElement("span");
  text.className = "hm-picks-text";
  const value = document.createElement("b");
  value.textContent = pick.key;
  text.append(`${column.label}: `, value);
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "hm-picks-clear";
  clear.setAttribute("aria-label", `Clear ${column.label}: ${pick.key}`);
  clear.innerHTML =
    '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  clear.addEventListener("click", () => {
    context.refocus = focused()
      ? { ...pick, from: context.pickedIn, held: document.activeElement }
      : undefined;
    context.wiring?.choose(
      undefined,
      `Cleared ${column.label}: ${pick.key}, showing every ${column.label.toLowerCase()}`,
    );
  });
  slot.replaceChildren(text, clear);
  slot.hidden = false;
}

export function wirePicks(next: Wiring, root: PickRoot = document): void {
  contextOf(root).wiring = next;
}

function toggle(id: string, key: string | null | undefined, from: Element): void {
  const context = contextOf(from);
  const { current, wiring } = context;
  const column = wiring?.columns.find((c) => c.id === id);
  if (!wiring || !column || key === null || key === undefined) return;
  const keyboard = focused();
  if (current?.id === id && current.key === key) {
    context.refocus = keyboard
      ? { id, key, used: cardOf(from), from: cardOf(from), held: document.activeElement }
      : undefined;
    wiring.choose(
      undefined,
      `Cleared ${column.label}: ${key}, showing every ${column.label.toLowerCase()}`,
    );
    return;
  }
  const pick = { id, key };
  if (!wiring.has(pick)) return;
  const pickedIn = cardOf(from);
  context.pickedIn = pickedIn;
  context.refocus = keyboard
    ? { ...pick, used: pickedIn, from: pickedIn, held: document.activeElement }
    : undefined;
  wiring.choose(pick, `Filtered to ${column.label}: ${key}`);
}

function runtimeJson<T>(root: Element): T | undefined {
  const text = root.querySelector(":scope > script[type='application/json']")?.textContent;
  return text ? (JSON.parse(text) as T) : undefined;
}

function pressable(host: HTMLElement, inner: Element | null, label: string): HTMLButtonElement {
  const existing = host.querySelector<HTMLButtonElement>(":scope .hm-pick-b");
  if (existing) return existing;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hm-pick-b";
  button.setAttribute("aria-description", label);
  if (inner) {
    inner.replaceWith(button);
    button.append(inner);
  } else {
    button.append(...host.childNodes);
    host.append(button);
  }
  return button;
}

function paintRows(root: HTMLElement, id: string, rows: HTMLElement[], label: string): void {
  const { current, wiring } = contextOf(root);
  for (const row of rows) {
    const key = row.dataset.hmK ?? "";
    const on = current?.id === id && current.key === key;
    const can = wiring?.has({ id, key }) === true || on;
    row.classList.toggle("hm-picked", on);
    row.classList.toggle("hm-pickable", can);
    const host = row.matches("tr") ? row.querySelector<HTMLElement>("th") : row;
    const existing = host?.querySelector<HTMLButtonElement>(".hm-pick-b");
    if (!can) {
      existing?.setAttribute("disabled", "");
      continue;
    }
    if (!host) continue;
    const name = row.matches("tr")
      ? host.querySelector(":scope > span")
      : host.querySelector(".hm-ml-n, .hm-hx-l");
    const button =
      existing ?? pressable(host, name, `Filters the page to this ${label.toLowerCase()}`);
    button.removeAttribute("disabled");
    button.setAttribute("aria-pressed", String(on));
  }
}

function paintChart(figure: HTMLElement, id: string): void {
  const chart = runtimeJson<{ kind: string; keys?: (string | null)[]; cuts?: number[] }>(figure);
  const keys = chart?.keys ?? [];
  const { current } = contextOf(figure);
  const at = current?.id === id ? keys.indexOf(current.key) : -1;
  for (const svg of figure.querySelectorAll<SVGSVGElement>("svg[data-hm-kind]")) {
    svg.querySelector(".hm-pick-band")?.remove();
    svg.classList.toggle("hm-picked", at >= 0 && chart?.kind === "pie");
    if (chart?.kind === "pie") {
      svg.querySelectorAll(".hm-slice").forEach((slice, k) => {
        slice.classList.toggle("hm-sel", k === at);
      });
      continue;
    }
    if (at < 0) continue;
    const n = keys.length;
    const [a = 0, b = 0] = (svg.getAttribute("data-hm-band") ?? "").split(",").map(Number);
    const step = n > 0 ? (b - a) / n : 0;
    const [left = 0, top = 0, right = 0, bottom = 0] = (svg.getAttribute("data-hm-plot") ?? "")
      .split(",")
      .map(Number);
    const vertical = svg.getAttribute("data-hm-o") === "v";
    const from = a + at * step;
    const band = document.createElementNS(SVG_NS, "rect");
    for (const [name, value] of Object.entries({
      x: vertical ? from : left,
      y: vertical ? top : from,
      width: vertical ? step : right - left,
      height: vertical ? bottom - top : step,
      class: "hm-pick-band",
    })) {
      band.setAttribute(name, String(value));
    }
    svg.insertBefore(band, svg.firstChild);
  }
}

function paintMap(figure: HTMLElement, id: string): void {
  const map = runtimeJson<{ keys?: Record<string, string> }>(figure);
  const keys = map?.keys ?? {};
  const { current } = contextOf(figure);
  const regions = Object.keys(keys).filter((r) => current?.id === id && keys[r] === current.key);
  for (const svg of figure.querySelectorAll<SVGSVGElement>("svg[data-hm-kind=map]")) {
    svg.querySelector(".hm-pick-ring")?.remove();
    if (regions.length === 0) continue;
    const ring = document.createElementNS(SVG_NS, "g");
    ring.setAttribute("class", "hm-pick-ring");
    for (const region of regions) {
      const d = svg
        .querySelector(`.hm-regions [data-hm-r="${CSS.escape(region)}"]`)
        ?.getAttribute("d");
      if (!d) continue;
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      path.setAttribute("stroke-width", "2.5");
      path.setAttribute("vector-effect", "non-scaling-stroke");
      path.setAttribute("stroke-linejoin", "round");
      ring.append(path);
    }
    svg.querySelector(".hm-hover")?.before(ring);
  }
  for (const li of figure.querySelectorAll<HTMLElement>(".hm-map-list li[data-hm-r]")) {
    li.classList.toggle("hm-picked", regions.includes(li.getAttribute("data-hm-r") ?? ""));
  }
}

/** Makes the categories of a block tagged with a pick column pick, until signal aborts. */
export function listenForPicks(host: HTMLElement, signal: AbortSignal): void {
  const id = () => host.dataset.hmPick ?? "";
  if (host.matches("[data-hm-chart]")) {
    host.addEventListener(
      "hm-pick",
      (event) => {
        const keys = runtimeJson<{ keys?: (string | null)[] }>(host)?.keys ?? [];
        toggle(id(), keys[(event as CustomEvent<number>).detail], host);
      },
      { signal },
    );
  } else if (host.matches("[data-hm-map]")) {
    host.addEventListener(
      "hm-pick",
      (event) => {
        const keys = runtimeJson<{ keys?: Record<string, string> }>(host)?.keys ?? {};
        toggle(id(), keys[(event as CustomEvent<string>).detail], host);
      },
      { signal },
    );
  } else {
    host.addEventListener(
      "click",
      (event) => {
        const row = (event.target as Element).closest<HTMLElement>("[data-hm-k]");
        if (row && host.contains(row) && row.classList.contains("hm-pickable"))
          toggle(id(), row.dataset.hmK, row);
      },
      { signal },
    );
  }
}

let parsedFrom: string | undefined;
let parsedColumns: PickColumn[] = [];

function pageColumns(): PickColumn[] {
  const text = document.querySelector("script[data-hm-segments]")?.textContent ?? "";
  if (text !== parsedFrom) {
    parsedFrom = text;
    parsedColumns = text === "" ? [] : ((JSON.parse(text).crossfilter as PickColumn[]) ?? []);
  }
  return parsedColumns;
}

export function tagPicks(root: Node & ParentNode): void {
  const columns =
    root.getRootNode() instanceof ShadowRoot
      ? (contextOf(root).wiring?.columns ?? [])
      : pageColumns();
  for (const column of columns) {
    for (const block of column.blocks) {
      const selector = `[aria-labelledby="hm-${CSS.escape(block)}-t"]`;
      const cards = [
        ...(root instanceof HTMLElement && root.matches(selector) ? [root] : []),
        ...root.querySelectorAll<HTMLElement>(selector),
      ];
      for (const card of cards) {
        const hosts = card.querySelectorAll<HTMLElement>(
          "figure[data-hm-chart], figure[data-hm-map], table.hm-table, table.hm-hx-t, .hm-bar-list > ol",
        );
        for (const host of hosts) host.dataset.hmPick = column.id;
      }
    }
  }
}

export function paintPicks(root: Node & ParentNode): void {
  const context = contextOf(root);
  const { wiring } = context;
  if (!wiring) return;
  const target = context.refocus;
  const hosts = [
    ...(root instanceof HTMLElement && root.matches("[data-hm-pick]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-hm-pick]"),
  ];
  for (const host of hosts) {
    const id = host.dataset.hmPick ?? "";
    const column = wiring.columns.find((c) => c.id === id);
    host.classList.toggle("hm-pickable", column !== undefined);
    if (!column) continue;
    if (host.matches("[data-hm-chart]")) paintChart(host, id);
    else if (host.matches("[data-hm-map]")) paintMap(host, id);
    else paintRows(host, id, [...host.querySelectorAll<HTMLElement>("[data-hm-k]")], column.label);
  }
  if (target === undefined) return;
  context.refocus = undefined;
  const active = document.activeElement;
  if (
    active !== null &&
    active !== document.body &&
    (active !== target.held || (active.shadowRoot?.activeElement ?? null) !== null)
  )
    return;
  const used = hosts.filter(
    (h) => target.used !== undefined && cardOf(h) === target.used && h.checkVisibility(),
  );
  const controlIn = (host: HTMLElement) =>
    [...host.querySelectorAll<HTMLElement>("[data-hm-k]")]
      .find((r) => r.dataset.hmK === target.key)
      ?.querySelector<HTMLElement>(".hm-pick-b:not([disabled])") ??
    [...host.querySelectorAll<HTMLElement>("svg[data-hm-kind]")].find(
      (svg) => svg.getBoundingClientRect().width > 0,
    );
  const page = root.getRootNode() as PickRoot;
  const chip = page.querySelector<HTMLElement>("[data-hm-picks]:not([hidden]) button");
  const block = wiring.columns.find((c) => c.id === target.id)?.blocks[0];
  const title = page.getElementById(target.from ?? (block === undefined ? "" : `hm-${block}-t`));
  if (title && !title.hasAttribute("tabindex")) title.tabIndex = -1;
  (used.map(controlIn).find(Boolean) ?? chip ?? title)?.focus();
}

function cardOf(element: Element): string | undefined {
  return element.closest("[aria-labelledby]")?.getAttribute("aria-labelledby") ?? undefined;
}
