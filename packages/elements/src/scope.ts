import type { Pick } from "../../hatchmark/runtime/picks.js";
import { PHONE_VIEWPORT } from "../../hatchmark/src/render/block.js";
import { themeVariables } from "../../hatchmark/src/render/page.js";
import { pickChipStyles } from "../../hatchmark/src/render/pick.js";
import { themeFor } from "../../hatchmark/src/render/theme.js";
import { Base, type ChartState, HatchmarkChart, retheme } from "./chart.js";

/** The pick of each dashboard in a scope, by dashboard and then by pick filter id. */
export type Picks = Record<string, Record<string, string>>;

export interface PickDetail {
  dashboard: string;
  picks: Picks;
  source: { block: string };
  cleared?: string;
}

function parsePicks(json: string): Picks {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? (value as Picks) : {};
  } catch {
    return {};
  }
}

const CLEAR_ICON =
  '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function chipStyles(): string {
  const theme = themeFor();
  const { weight, size, lineHeight } = theme.type.body;
  const dark = `${themeVariables(theme, "dark", false)};--hm-shadow:none`;
  return [
    `.hm-chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;font:${weight} ${size}px/${lineHeight}px var(--hm-font);--hm-font:"${theme.font.family}",${theme.font.fallback};${themeVariables(theme, "light", false)};--hm-shadow:0 4px 12px rgba(0,0,0,.08)}`,
    `.hm-chips[hidden]{display:none}.hm-chips[data-mode=dark]{${dark}}@media (prefers-color-scheme:dark){.hm-chips:not([data-mode]){${dark}}}`,
    pickChipStyles(theme, `@media ${PHONE_VIEWPORT}`),
    `@media ${PHONE_VIEWPORT}{.hm-chips .hm-picks{position:static;justify-content:normal;padding:3px 3px 3px 10px;box-shadow:none}.hm-chips[data-float]{position:fixed;left:16px;right:16px;bottom:16px;z-index:30;margin:0;padding:6px;flex-direction:column;gap:6px;background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:20px;box-shadow:var(--hm-shadow)}.hm-chips[data-float] .hm-picks{justify-content:space-between;border:0;padding:0 0 0 8px}}`,
    `.hm-reserve{display:none}@media ${PHONE_VIEWPORT}{.hm-reserve{display:block;height:var(--hm-reserve,0px)}}`,
  ].join("");
}

const scopes = new Set<HatchmarkScope>();

/** Scopes by when a reader last picked in them: only the latest one's chips float on a phone. */
const picked: HatchmarkScope[] = [];

function forget(scope: HatchmarkScope): void {
  const at = picked.indexOf(scope);
  if (at !== -1) picked.splice(at, 1);
}

/** Floats the latest picked scope's bar, and leaves its height free at the end of every scope. */
function refloat(): void {
  const top =
    picked.findLast((scope) => scope.hasPicks()) ?? [...scopes].find((scope) => scope.hasPicks());
  for (const scope of scopes) scope.float(scope === top);
  const height = top?.floatingHeight() ?? 0;
  for (const scope of scopes) scope.reserve(height);
}

const resized =
  typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => refloat());

if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
  new MutationObserver(() => {
    for (const scope of scopes) scope.applyTheme();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

/** Charts inside one scope share an endpoint and a theme, filter each other and show one build. */
export class HatchmarkScope extends Base {
  static observedAttributes = ["endpoint", "theme", "picks"];

  #picks: Picks = {};
  #controlled = false;
  #build: string | undefined;
  #live: HTMLElement | undefined;
  #chips: HTMLElement | undefined;
  #reserve: HTMLElement | undefined;
  #labels = new Map<string, string>();
  #sources = new Map<string, HatchmarkChart>();
  #connected = false;

  get endpoint(): string {
    return this.getAttribute("endpoint") ?? "";
  }
  set endpoint(value: string) {
    this.setAttribute("endpoint", value);
  }

  get theme(): "auto" | "light" | "dark" {
    const theme = this.getAttribute("theme");
    return theme === "light" || theme === "dark" ? theme : "auto";
  }
  set theme(value: "auto" | "light" | "dark") {
    this.setAttribute("theme", value);
  }

  /**
   * The picks on screen. Setting them, or the picks attribute as JSON, makes the scope controlled:
   * a pick then only reports. Setting undefined hands them back to the scope.
   */
  get picks(): Picks {
    return this.#picks;
  }
  set picks(value: Picks | string | undefined) {
    this.#controlled = value !== undefined;
    this.#apply(typeof value === "string" ? parsePicks(value) : (value ?? {}));
  }

  connectedCallback(): void {
    this.#connected = true;
    scopes.add(this);
    retheme();
    if (!this.shadowRoot) {
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = `<style>${chipStyles()}</style><div class="hm-chips" part="picks" hidden></div><slot></slot><div class="hm-reserve"></div><p aria-live="polite" style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap"></p>`;
      this.#live = root.querySelector("p") ?? undefined;
      this.#chips = root.querySelector<HTMLElement>(".hm-chips") ?? undefined;
      this.#reserve = root.querySelector<HTMLElement>(".hm-reserve") ?? undefined;
    }
    if (this.#chips) resized?.observe(this.#chips);
    this.applyTheme();
    this.#paintChips();
  }

  disconnectedCallback(): void {
    scopes.delete(this);
    if (this.#chips) resized?.unobserve(this.#chips);
    forget(this);
    refloat();
  }

  /** Whether any chart in the scope has a pick on. */
  hasPicks(): boolean {
    return Object.keys(this.#picks).length > 0;
  }

  /** Lets the scope's pick chips float together in one bar at the bottom of a phone's screen. */
  float(on: boolean): void {
    this.#chips?.toggleAttribute("data-float", on);
  }

  /** The height the floating bar covers from the bottom of the screen, or 0 when it is inline. */
  floatingHeight(): number {
    const bar = this.#chips;
    if (!bar || bar.hidden || getComputedStyle(bar).position !== "fixed") return 0;
    return Math.ceil(window.innerHeight - bar.getBoundingClientRect().top) + 16;
  }

  /** Leaves room at the end of the scope so the floating bar can be scrolled off anything in it. */
  reserve(height: number): void {
    this.#reserve?.style.setProperty("--hm-reserve", `${height}px`);
  }

  /** Takes the scope's theme, or for auto the nearest ancestor's data-theme, for the pick chips. */
  applyTheme(): void {
    const own = this.theme;
    const inherited = this.parentElement?.closest("[data-theme]")?.getAttribute("data-theme");
    const mode =
      own !== "auto" ? own : inherited === "light" || inherited === "dark" ? inherited : "";
    if (mode === "") this.#chips?.removeAttribute("data-mode");
    else this.#chips?.setAttribute("data-mode", mode);
  }

  #label(dashboard: string, id: string): string {
    return this.#labels.get(JSON.stringify([dashboard, id])) ?? id.replaceAll("_", " ");
  }

  #paintChips(): void {
    const bar = this.#chips;
    if (!bar) return;
    const chips = Object.entries(this.#picks).flatMap(([dashboard, picks]) =>
      Object.entries(picks).map(([id, key]) => {
        const label = this.#label(dashboard, id);
        const chip = document.createElement("div");
        chip.className = "hm-picks";
        const text = document.createElement("span");
        text.className = "hm-picks-text";
        const value = document.createElement("b");
        value.textContent = key;
        text.append(`${label}: `, value);
        const clear = document.createElement("button");
        clear.type = "button";
        clear.className = "hm-picks-clear";
        clear.setAttribute("aria-label", `Clear ${label}: ${key}`);
        clear.dataset.dashboard = dashboard;
        clear.dataset.pick = id;
        clear.innerHTML = CLEAR_ICON;
        clear.addEventListener("click", (event) =>
          this.#clear(dashboard, id, label, key, event.detail === 0),
        );
        chip.append(text, clear);
        return chip;
      }),
    );
    const held = this.shadowRoot?.activeElement;
    bar.replaceChildren(...chips);
    bar.hidden = chips.length === 0;
    refloat();
    if (!(held instanceof HTMLElement) || !held.matches(".hm-picks-clear")) return;
    const { dashboard = "", pick = "" } = held.dataset;
    const same = [...bar.querySelectorAll<HTMLElement>(".hm-picks-clear")].find(
      (clear) => clear.dataset.dashboard === dashboard && clear.dataset.pick === pick,
    );
    if (same) same.focus();
    else {
      const source = this.#source(dashboard, pick);
      if (source) this.#refocus(source, true)();
    }
  }

  /**
   * Gives focus back to a pick's chart once focus fell to the page, now and when the chart next
   * draws, since the draw replaces the element that held it.
   */
  #refocus(source: HatchmarkChart, keyboard: boolean): () => void {
    const move = () => {
      const lost = document.activeElement;
      if (lost !== null && lost !== document.body && lost !== this) return;
      const root = source.shadowRoot;
      const target =
        root?.getElementById(`hm-${source.block.slice(source.dashboard.length + 1)}-t`) ??
        root?.querySelector<HTMLElement>(".hm-pick-b");
      if (target && !target.hasAttribute("tabindex") && !target.matches("button"))
        target.tabIndex = -1;
      target?.focus({ preventScroll: !keyboard });
    };
    const ready = (event: Event) => {
      if ((event as CustomEvent<ChartState>).detail.status !== "ready") return;
      source.removeEventListener("hatchmark-state", ready);
      move();
    };
    source.addEventListener("hatchmark-state", ready);
    return move;
  }

  /** The chart a pick came from: the one a reader picked in, else one that offers the pick. */
  #source(dashboard: string, id: string): HatchmarkChart | undefined {
    const known = this.#sources.get(dashboard);
    if (known?.isConnected) return known;
    const charts = this.#charts().filter((chart) => chart.dashboard === dashboard);
    return charts.find((chart) => chart.payload?.block.pick?.id === id) ?? charts[0];
  }

  #clear(dashboard: string, id: string, label: string, key: string, keyboard: boolean): void {
    const source = this.#source(dashboard, id);
    if (source) this.#refocus(source, keyboard);
    const next = { ...this.#picks };
    delete next[dashboard];
    if (!this.#controlled) {
      this.#apply(next);
      if (this.#live)
        this.#live.textContent = `Cleared ${label}: ${key}, showing every ${label.toLowerCase()}`;
    }
    this.#report({ dashboard, picks: next, source: { block: "" } });
  }

  attributeChangedCallback(name: string, before: string | null, after: string | null): void {
    if (before === after) return;
    if (name === "picks") this.picks = after ?? undefined;
    else if (!this.#connected) return;
    else if (name === "theme") {
      this.applyTheme();
      retheme();
    } else for (const chart of this.#charts()) chart.load();
  }

  picksOf(dashboard: string): Record<string, string> {
    return this.#picks[dashboard] ?? {};
  }

  #charts(dashboard?: string): HatchmarkChart[] {
    return [...this.querySelectorAll("hatchmark-chart")].filter(
      (chart): chart is HatchmarkChart =>
        chart instanceof HatchmarkChart &&
        chart.scope() === this &&
        (dashboard === undefined || chart.dashboard === dashboard),
    );
  }

  #apply(next: Picks): void {
    const before = this.#picks;
    this.#picks = Object.fromEntries(
      Object.entries(next).filter(([, picks]) => Object.keys(picks).length > 0),
    );
    const changed = new Set(
      [...Object.keys(before), ...Object.keys(this.#picks)].filter(
        (d) => !sameJson(before[d], this.#picks[d]),
      ),
    );
    for (const chart of this.#charts()) if (changed.has(chart.dashboard)) chart.load();
    this.#paintChips();
  }

  #report(detail: PickDetail): void {
    this.dispatchEvent(
      new CustomEvent("hatchmark-pick", { bubbles: true, composed: true, detail }),
    );
  }

  /** A reader picked a value in a chart, or cleared it. */
  choose(dashboard: string, pick: Pick | undefined, source: HatchmarkChart, text: string): void {
    const next = { ...this.#picks };
    if (pick === undefined) delete next[dashboard];
    else {
      next[dashboard] = { [pick.id]: pick.key };
      this.#sources.set(dashboard, source);
      forget(this);
      picked.push(this);
    }
    if (!this.#controlled) {
      this.#apply(next);
      if (this.#live) this.#live.textContent = text;
    }
    this.#report({ dashboard, picks: next, source: { block: source.block } });
  }

  /** The server dropped a pick its filters leave with no rows. */
  cleared(dashboard: string, id: string): void {
    const key = this.#picks[dashboard]?.[id];
    if (key === undefined) return;
    const next = { ...this.#picks };
    delete next[dashboard];
    this.#apply(next);
    if (this.#live)
      this.#live.textContent = `${id.replaceAll("_", " ")} ${key} cleared: no data for it under these filters`;
    this.#report({ dashboard, picks: next, source: { block: "" }, cleared: id });
  }

  /**
   * Whether a chart may show a payload. A payload from another build than the one on screen
   * makes every other chart fetch again, so one screen never mixes two builds for long.
   */
  accept(
    chart: HatchmarkChart,
    payload: {
      build?: string;
      dashboard: string;
      block: { pick?: { id: string; label?: string } };
    },
  ): boolean {
    const pick = payload.block.pick;
    const named = pick?.label && JSON.stringify([payload.dashboard, pick.id]);
    if (named && pick.label !== this.#labels.get(named)) {
      this.#labels.set(named, pick.label as string);
      this.#paintChips();
    }
    if (payload.build === undefined || payload.build === this.#build) return true;
    const first = this.#build === undefined;
    this.#build = payload.build;
    if (!first) for (const other of this.#charts()) if (other !== chart) other.load();
    return true;
  }
}
