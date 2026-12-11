import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import {
  cardKey,
  checkButton,
  grainsOf,
  METRIC,
  METRIC_KEY,
  mount,
  release,
  segmented,
  selectGrain,
} from "@hatchmark/render/interact";
import {
  type Engine,
  loadEngine,
  type PeriodView,
} from "@hatchmark/render/interact/period-engine.js";
import {
  crossKey,
  currentPick,
  type Pick,
  type PickColumn,
  paintPicks,
  setPick,
  wirePicks,
} from "@hatchmark/render/interact/picks.js";
import { writeBareParam, writeParam, writeParams } from "@hatchmark/render/interact/query.js";
import { readZooms, settleZooms } from "@hatchmark/render/interact/zoom.js";
import { pickHasRows } from "../src/compiler/pick-rows.js";
import { mountFind } from "./find.js";
import { mountNav } from "./nav.js";
import { linkPages } from "./pages.js";
import { mountPeriod } from "./period-control.js";
import { mountSelect, type SelectHandle } from "./select.js";

let redrawn: ((picks: NonNullable<PeriodView["picks"]>) => void) | undefined;

function keepBands(grid: HTMLElement, next: ParentNode): void {
  const bands = new Map(
    [...grid.querySelectorAll<HTMLElement>("[data-hm-filter-band]")].map((b) => [
      b.dataset.hmFilterBand,
      b,
    ]),
  );
  for (const band of next.querySelectorAll<HTMLElement>("[data-hm-filter-band]")) {
    const live = bands.get(band.dataset.hmFilterBand);
    if (live) band.replaceChildren(...live.childNodes);
  }
}

function fillGrid(grid: HTMLElement, blocks: string): void {
  const next = document.createElement("template");
  next.innerHTML = blocks;
  keepBands(grid, next.content);
  grid.replaceChildren(next.content);
  hideIdle(grid);
}

function hideIdle(grid: HTMLElement): void {
  for (const band of grid.querySelectorAll<HTMLElement>("[data-hm-filter-band]")) {
    const idle = new Set(band.dataset.hmIdle?.split(" "));
    for (const control of band.querySelectorAll<HTMLElement>("[data-hm-select]"))
      control.hidden = idle.has(control.dataset.hmSelect ?? "");
  }
}

function syncAttributes(node: Element, next: Element): void {
  const kept = node === document.activeElement ? "tabindex" : undefined;
  for (const { name } of [...node.attributes])
    if (name !== kept && !next.hasAttribute(name)) node.removeAttribute(name);
  for (const { namespaceURI, name, value } of next.attributes)
    if (node.getAttribute(name) !== value) node.setAttributeNS(namespaceURI, name, value);
}

function patch(node: Node, next: Node): void {
  if (node.isEqualNode(next)) return;
  if (
    node instanceof Element &&
    next instanceof Element &&
    node.namespaceURI === next.namespaceURI &&
    node.localName === next.localName &&
    node.childNodes.length === next.childNodes.length
  ) {
    syncAttributes(node, next);
    patchChildren(node, next);
  } else node.parentNode?.replaceChild(next, node);
}

function patchChildren(parent: Node, next: Node): void {
  const fresh = [...next.childNodes];
  for (const [i, child] of [...parent.childNodes].entries()) patch(child, fresh[i] as Node);
}

const BLOCK = ".hm-kpi, .hm-card";

const CONTROLS =
  ":is([data-hm-period],[data-hm-select],[data-hm-segment-filter],[data-hm-grain-filter],main .hm-seg) button";

function blockKey(block: Element): string {
  const id =
    block.getAttribute("data-hm-pending") ??
    block.getAttribute("data-hm-restricted") ??
    /^hm-(.+)-[tp]$/.exec(block.getAttribute("aria-labelledby") ?? "")?.[1] ??
    block.querySelector("[data-hm-chart]")?.getAttribute("data-hm-chart");
  return id ?? block.querySelector(".hm-kpi-label, h2")?.textContent ?? block.textContent ?? "";
}

const elementKey = (el: Element) =>
  [
    el.localName,
    el.id,
    el.getAttribute("name"),
    el.getAttribute("aria-controls"),
    el instanceof HTMLElement && el.dataset.hmHref !== undefined
      ? el.dataset.hmHref
      : el.getAttribute("href"),
    el.textContent,
  ].join("\n");

function blockIn(grid: HTMLElement, el: Element): Element | undefined {
  const at = el.closest(BLOCK);
  return at !== null && grid.contains(at) ? at : undefined;
}

function identity(grid: HTMLElement, el: Element): string {
  const block = blockIn(grid, el);
  return `${block ? blockKey(block) : ""}\n${elementKey(el)}`;
}

const peers = (grid: HTMLElement, localName: string, id: string) =>
  [...grid.getElementsByTagName(localName)].filter((el) => identity(grid, el) === id);

const sameBlocks = (grid: HTMLElement, key: string) =>
  [...grid.querySelectorAll(BLOCK)].filter((at) => blockKey(at) === key);

function paintGrid(grid: HTMLElement, blocks: string): void {
  const focused = document.activeElement;
  const held = focused && focused !== grid && grid.contains(focused) ? focused : undefined;
  const id = held && identity(grid, held);
  const nth = held && id !== undefined ? peers(grid, held.localName, id).indexOf(held) : -1;
  const container = held && blockIn(grid, held);
  const block = container && blockKey(container);
  const blockNth =
    container && block !== undefined ? sameBlocks(grid, block).indexOf(container) : -1;
  const next = document.createElement("template");
  next.innerHTML = blocks;
  keepBands(grid, next.content);
  if (grid.childNodes.length === next.content.childNodes.length) patchChildren(grid, next.content);
  else grid.replaceChildren(next.content);
  hideIdle(grid);
  if (held === undefined || id === undefined || held.isConnected) return;
  const twin = peers(grid, held.localName, id)[nth];
  const target =
    twin ?? (block === undefined ? undefined : sameBlocks(grid, block)[blockNth]) ?? grid;
  if (!(target instanceof HTMLElement || target instanceof SVGElement)) return;
  if (target !== twin && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
}

function stall(): void {
  const grid = document.querySelector<HTMLElement>("main");
  const waiting = grid?.querySelectorAll("[data-hm-pending][aria-busy]") ?? [];
  if (!grid || waiting.length === 0) return;
  for (const block of waiting) block.removeAttribute("aria-busy");
  const note = document.createElement("p");
  note.className = "hm-load-failed";
  note.setAttribute("role", "alert");
  note.textContent = "This page's data didn't load. Reload the page to try again.";
  grid.before(note);
}

function redraw(view: PeriodView): void {
  const grid = document.querySelector<HTMLElement>("main");
  if (!grid) return;
  release(grid);
  const focused = document.activeElement;
  const scrolled = window.scrollY;
  fillGrid(grid, view.blocks);
  mount(grid);
  if (window.scrollY !== scrolled) window.scrollTo(window.scrollX, scrolled);
  if (
    focused instanceof HTMLElement &&
    focused !== document.activeElement &&
    grid.contains(focused)
  )
    focused.focus({ preventScroll: true });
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

/**
 * Reads the metric each switching map shows from the query, as `metric.<block id>=<metric>`. Of
 * several values for one map the last one it offers counts, and the query keeps only that one.
 */
function readMetrics(params: URLSearchParams): void {
  const grains = grainsOf(document);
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
  const grains = grainsOf(document);
  for (const card of document.querySelectorAll<HTMLElement>("[data-hm-values]")) {
    const first = card.querySelector<HTMLElement>(".hm-seg button")?.dataset.hmGrain;
    const key = grains.cards.get(cardKey(card)) ?? first;
    if (key !== undefined) selectGrain(card, key);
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
      const grains = grainsOf(document);
      grains.page = key;
      for (const card of cards()) if (selectGrain(card, key)) grains.cards.delete(cardKey(card));
      writeParam(id, key === initial ? undefined : key);
    };
    segmented(group, choose, new AbortController().signal);
    const requested = params.get(id);
    if (requested !== null) {
      if (buttons.some((b) => b.dataset.hmGrain === requested)) choose(requested);
      else writeParam(id, undefined);
    }
  }
  readZooms(params);
  readMetrics(params);
  addEventListener("popstate", followMetrics);
  mount(document);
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
      listed?: true;
    }[];
    combine?: { selects: string[]; bases: Record<string, unknown> };
    crossfilter?: PickColumn[];
    picks?: Record<string, PickState>;
  };
  let parsed: Payload = readSegments(JSON.parse(payload));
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
  const restore = () => {
    const on = initialSegments === "" ? [] : initialSegments.split(",");
    for (const b of buttons)
      b.setAttribute("aria-pressed", String(on.includes(b.dataset.hmSegment ?? "")));
    for (const select of selects) select.set(initialSelects.get(select.id) ?? []);
    setPick(undefined);
  };
  const show = async (announce: string | undefined) => {
    const chosen = key();
    const grid = document.querySelector<HTMLElement>("main");
    if (states[chosen] === undefined) grid?.setAttribute("aria-busy", "true");
    const state = await stateOf(chosen).finally(() => {
      if (key() === chosen) grid?.removeAttribute("aria-busy");
    });
    if (key() !== chosen) return;
    if (state === undefined) {
      if (chosen !== initial) {
        restore();
        void show("This view is not available, showing the page as it opens");
      }
      return;
    }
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
      choices?.blanks !== true && choices?.listed !== true,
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
  const order = (select: SelectHandle) =>
    parsed.selects?.findIndex((s) => s.id === select.id) ?? -1;
  selects.sort((a, b) => order(a) - order(b));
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
    parsed = readSegments(JSON.parse(next));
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
      continue;
    }
    writeParam(column.id, undefined);
    if (wanted !== "")
      live.textContent = `${column.label} ${wanted} cleared: no data for it under these filters`;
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
    hatchmark?: { mount(root: ParentNode): void; release(root: ParentNode): void; refresh(): void };
  }
}

interface SplitPage {
  data: unknown;
  order: { blocks: string[] };
  parts: { block: string; pick?: string; href: string }[];
  stubs: { id: string }[];
  engine: string;
  geo: string[];
  palette: string;
}

async function loadParts(): Promise<void> {
  const script = document.querySelector("script[data-hm-split]");
  const grid = document.querySelector<HTMLElement>("main");
  if (!script?.textContent || !grid) return;
  const split = JSON.parse(script.textContent) as SplitPage;
  const periods = document.querySelector("script[data-hm-periods]");
  const segments = document.querySelector("script[data-hm-segments]");
  const page = {
    data: split.data,
    ...(periods?.textContent ? { periods: JSON.parse(periods.textContent) } : {}),
    ...(segments?.textContent ? { segments: readSegments(JSON.parse(segments.textContent)) } : {}),
  };
  const ranges = () =>
    JSON.parse(document.querySelector("script[data-hm-ranges]")?.textContent ?? "{}");
  const hold = () => {
    for (const button of document.querySelectorAll(CONTROLS))
      if (!button.hasAttribute("aria-disabled")) {
        button.setAttribute("aria-disabled", "true");
        button.setAttribute("data-hm-held", "");
      }
  };
  hold();
  const arrived: unknown[] = [];
  let ready: Engine | undefined;
  let frame = 0;
  const paint = () => {
    frame = 0;
    const parts = arrived.filter((part) => part !== undefined);
    if (ready === undefined || parts.length === 0) return;
    const blocks = new Set(
      split.parts.flatMap((part, i) => (arrived[i] === undefined ? [] : [part.block])),
    );
    ready.restrict(
      split.stubs.flatMap((stub) => (blocks.has(stub.id) ? [] : [{ ...stub, pending: true }])),
      split.order.blocks,
    );
    const scrolled = window.scrollY;
    paintGrid(
      grid,
      ready.render(ready.join({ page, order: split.order }, parts).data, ranges()).blocks,
    );
    hold();
    if (window.scrollY !== scrolled) window.scrollTo(window.scrollX, scrolled);
  };
  const progressive = location.search === "";
  const schedule = () => {
    if (progressive && frame === 0) frame = requestAnimationFrame(paint);
  };
  const loading = loadEngine(split.engine, split.geo);
  const request = (part: SplitPage["parts"][number], i: number) =>
    fetch(part.href, part.pick === undefined ? {} : { priority: "low" })
      .then((response) => (response.ok ? (response.json() as Promise<unknown>) : undefined))
      .catch(() => undefined)
      .then((body) => {
        if (body !== undefined && part.pick === undefined) {
          arrived[i] = body;
          schedule();
        }
        return body;
      });
  const blocksFirst = split.parts.map((part, i) =>
    part.pick === undefined ? request(part, i) : undefined,
  );
  const fetched = Promise.all(split.parts.map((part, i) => blocksFirst[i] ?? request(part, i)));
  const engine = await loading;
  engine.look(split.palette);
  ready = engine;
  schedule();
  const loaded = await fetched;
  cancelAnimationFrame(frame);
  const failed = (pick: boolean) =>
    split.parts.filter((part, i) => loaded[i] === undefined && (part.pick !== undefined) === pick);
  const refused = new Set(failed(false).map((part) => part.block));
  const off = new Set(
    failed(true).flatMap((part) => (refused.has(part.block) ? [] : [part.pick as string])),
  );
  engine.restrict(
    split.stubs.filter((stub) => refused.has(stub.id)),
    split.order.blocks,
  );
  const parts = loaded.filter((part, i) => {
    const { block, pick } = split.parts[i] ?? { block: "" };
    return part !== undefined && !refused.has(block) && (pick === undefined || !off.has(pick));
  });
  const joined = engine.join({ page, order: split.order }, parts);
  const picked = joined.segments as
    | { crossfilter?: PickColumn[]; picks?: Record<string, unknown> }
    | undefined;
  if (picked && off.size > 0) {
    const labels = (picked.crossfilter ?? []).flatMap((c) => (off.has(c.id) ? [c.label] : []));
    if (labels.length > 0) {
      const note = document.createElement("p");
      note.className = "hm-picks-off";
      note.setAttribute("role", "status");
      note.textContent = `Picking by ${labels.join(", ")} isn't available on this page.`;
      grid.before(note);
    }
    picked.crossfilter &&= picked.crossfilter.map((column) =>
      off.has(column.id) ? { ...column, blocks: [], options: [] } : column,
    );
    if (picked.picks)
      picked.picks = Object.fromEntries(
        Object.entries(picked.picks).filter(([key]) => !off.has(JSON.parse(key)[1])),
      );
  }
  if (periods && joined.periods) periods.textContent = JSON.stringify(joined.periods);
  if (segments && joined.segments) segments.textContent = JSON.stringify(joined.segments);
  const { blocks, caption } = engine.render(joined.data, ranges());
  for (const button of document.querySelectorAll("[data-hm-held]")) {
    button.removeAttribute("aria-disabled");
    button.removeAttribute("data-hm-held");
  }
  document.querySelector("[data-hm-loading]")?.removeAttribute("data-hm-loading");
  paintGrid(grid, blocks);
  const shown = document.querySelector("[data-hm-caption]");
  if (shown) shown.textContent = caption;
}

window.hatchmark = { mount, release, refresh };
mountNav(document);
mountFind(document);
linkPages();
void loadParts().then(start, (error: unknown) => {
  console.error(error);
  stall();
});
