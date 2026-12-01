import type { Pick } from "../../hatchmark/runtime/picks.js";
import { Base, HatchmarkChart, retheme } from "./chart.js";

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

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

/** Charts inside one scope share an endpoint and a theme, filter each other and show one build. */
export class HatchmarkScope extends Base {
  static observedAttributes = ["endpoint", "theme", "picks"];

  #picks: Picks = {};
  #controlled = false;
  #build: string | undefined;
  #live: HTMLElement | undefined;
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
    retheme();
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML =
      '<slot></slot><p aria-live="polite" style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap"></p>';
    this.#live = root.querySelector("p") ?? undefined;
  }

  attributeChangedCallback(name: string, before: string | null, after: string | null): void {
    if (before === after) return;
    if (name === "picks") this.picks = after ?? undefined;
    else if (!this.#connected) return;
    else if (name === "theme") retheme();
    else for (const chart of this.#charts()) chart.load();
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
    else next[dashboard] = { [pick.id]: pick.key };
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
  accept(chart: HatchmarkChart, payload: { build?: string }): boolean {
    if (payload.build === undefined || payload.build === this.#build) return true;
    const first = this.#build === undefined;
    this.#build = payload.build;
    if (!first) for (const other of this.#charts()) if (other !== chart) other.load();
    return true;
  }
}
