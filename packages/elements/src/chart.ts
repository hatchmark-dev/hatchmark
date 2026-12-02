import { redrawAll } from "../../hatchmark/runtime/marks.js";
import { mount } from "../../hatchmark/runtime/mount.js";
import { type Pick, setPick, wirePicks } from "../../hatchmark/runtime/picks.js";
import { blockStyles, PHONE_VIEWPORT, renderBlock } from "../../hatchmark/src/render/block.js";
import type { Geographies } from "../../hatchmark/src/render/chart.js";
import type { BlockPayload } from "../../hatchmark/src/render/payload.js";
import { registerFonts } from "./fonts.js";
import { prepare } from "./geo.js";
import type { BlockName } from "./register.js";
import type { HatchmarkScope } from "./scope.js";
import { failed, lateNotice, waiting } from "./shell.js";
import { blockUrl, type Filters, type Period, problemOf } from "./url.js";

export type { Filters, Period } from "./url.js";

export interface ChartState {
  status: "loading" | "ready" | "error";
  error?: { code: string; message: string };
  build?: string;
}

export const Base = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

const charts = new Set<HatchmarkChart>();

const phoneViewport = typeof matchMedia === "undefined" ? undefined : matchMedia(PHONE_VIEWPORT);

/** Every connected chart takes its theme again, for a theme set on an ancestor. */
export function retheme(): void {
  for (const chart of charts) chart.applyTheme();
  redrawAll();
}

if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
  new MutationObserver(retheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
}

/** One Hatchmark block, fetched from serve's API or given as a payload, drawn at its own width. */
export class HatchmarkChart extends Base {
  static observedAttributes = ["block", "period", "endpoint", "theme"];

  static {
    phoneViewport?.addEventListener("change", () => {
      for (const chart of charts) chart.#draw();
    });
  }

  #period: Period | undefined;
  #filters: Filters = {};
  #given: BlockPayload | undefined;
  #givenFor = "";
  #payload: BlockPayload | undefined;
  #geographies: Geographies = {};
  #request: AbortController | undefined;
  #observer: ResizeObserver | undefined;
  #frame = 0;
  #width: number | undefined;
  #drawn = false;
  #unmount: (() => void) | undefined;
  #ready = false;
  #scheduled = false;

  get block(): BlockName {
    return (this.getAttribute("block") ?? "") as BlockName;
  }
  set block(value: BlockName) {
    this.setAttribute("block", value);
  }

  get dashboard(): string {
    const block = this.block;
    const dot = block.indexOf(".");
    return dot < 0 ? "" : block.slice(0, dot);
  }

  get period(): Period | undefined {
    return this.#period;
  }
  set period(value: Period | undefined) {
    if (JSON.stringify(value) === JSON.stringify(this.#period)) return;
    this.#period = value;
    this.load();
  }

  get filters(): Filters {
    return this.#filters;
  }
  set filters(value: Filters | undefined) {
    if (JSON.stringify(value ?? {}) === JSON.stringify(this.#filters)) return;
    this.#filters = value ?? {};
    this.load();
  }

  /**
   * A payload fetched elsewhere for the chart's block, period, filters and picks: the chart draws
   * it instead of fetching while they stay the same. Set period and filters first.
   */
  get payload(): BlockPayload | undefined {
    return this.#payload ?? this.#given;
  }
  set payload(value: BlockPayload | undefined) {
    this.#give(value);
    this.load();
  }

  #give(value: BlockPayload | undefined): void {
    this.#given = value;
    this.#givenFor = this.#query();
  }

  #query(): string {
    return JSON.stringify([this.#period ?? null, this.#filters]);
  }

  #givenFits(given: BlockPayload): boolean {
    const scope = this.scope();
    return (
      this.#givenFor === this.#query() &&
      `${given.dashboard}.${given.block.id}` === this.block &&
      (scope === null ||
        JSON.stringify(given.state.picks ?? {}) === JSON.stringify(scope.picksOf(this.dashboard)))
    );
  }

  scope(): HatchmarkScope | null {
    return this.closest("hatchmark-scope");
  }

  attributeChangedCallback(name: string, before: string | null, after: string | null): void {
    if (before === after) return;
    if (name === "theme") retheme();
    else {
      if (name === "period") this.#period = after ?? undefined;
      this.load();
    }
  }

  connectedCallback(): void {
    const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
    const rendered = [...root.children].find((e) =>
      e.matches("script[data-hm-payload]"),
    )?.textContent;
    registerFonts();
    this.#ready = true;
    charts.add(this);
    this.applyTheme();
    this.#observer = new ResizeObserver(([entry]) => {
      const width = Math.floor(entry?.contentRect.width ?? 0);
      if (width <= 0 || width === this.#width) return;
      this.#width = width;
      cancelAnimationFrame(this.#frame);
      this.#frame = requestAnimationFrame(() => this.#draw());
    });
    this.#observer.observe(this);
    if (this.#payload !== undefined) this.#unmount = mount(root);
    if (rendered && this.#payload === undefined && this.#given === undefined) {
      this.#drawn = true;
      this.#give(JSON.parse(rendered) as BlockPayload);
    }
    this.load();
  }

  disconnectedCallback(): void {
    this.#ready = false;
    charts.delete(this);
    this.#observer?.disconnect();
    this.#request?.abort();
    cancelAnimationFrame(this.#frame);
    this.#unmount?.();
    this.#unmount = undefined;
  }

  /** Takes its own theme, else the scope's, or for auto the nearest ancestor's data-theme, else the system's. */
  applyTheme(): void {
    const own = this.getAttribute("theme");
    const theme = own === "light" || own === "dark" ? own : (this.scope()?.theme ?? "auto");
    const inherited = this.parentElement?.closest("[data-theme]")?.getAttribute("data-theme");
    const mode =
      theme !== "auto" ? theme : inherited === "light" || inherited === "dark" ? inherited : "";
    if (mode === "") this.removeAttribute("data-theme");
    else if (this.getAttribute("data-theme") !== mode) this.setAttribute("data-theme", mode);
  }

  #url(): string | undefined {
    const endpoint = this.scope()?.endpoint || this.getAttribute("endpoint");
    return endpoint
      ? blockUrl(endpoint, this.block, {
          period: this.#period,
          filters: this.#filters,
          picks: this.scope()?.picksOf(this.dashboard),
        })
      : undefined;
  }

  /**
   * Fetches the block again for the current block, period, filters and picks, or draws the given
   * payload, once the changes made in the current task are all in.
   */
  load(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      void this.#run();
    });
  }

  async #run(): Promise<void> {
    if (!this.#ready) return;
    this.#request?.abort();
    const request = new AbortController();
    this.#request = request;
    const current = () => this.#request === request && !request.signal.aborted && this.isConnected;
    try {
      if (this.#given !== undefined && this.#givenFits(this.#given))
        return await this.#show(this.#given, current);
      const url = this.#url();
      if (url === undefined) return;
      this.#state({ status: "loading" });
      if (this.#payload === undefined && !this.#drawn) this.#paint(waiting());
      const response = await fetch(url, { credentials: "include", signal: request.signal });
      const body: unknown = await response.json().catch(() => null);
      if (!current()) return;
      if (!response.ok) {
        const error = problemOf(body, response.status);
        this.#payload = undefined;
        this.#paint(failed(error.code, error.message));
        this.#state({ status: "error", error });
        return;
      }
      await this.#show(body as BlockPayload, current);
    } catch (error) {
      if (!current()) return;
      const problem = { code: "network", message: String((error as Error).message ?? error) };
      this.#paint(failed(problem.code, problem.message));
      this.#state({ status: "error", error: problem });
    }
  }

  async #show(payload: BlockPayload, current: () => boolean): Promise<void> {
    const geographies = await prepare(payload);
    if (!current()) return;
    const scope = this.scope();
    if (scope && !scope.accept(this, payload)) return;
    this.#payload = payload;
    this.#geographies = geographies;
    this.#draw();
    this.#state({ status: "ready", ...(payload.build ? { build: payload.build } : {}) });
    if (payload.state.cleared !== undefined) scope?.cleared(this.dashboard, payload.state.cleared);
  }

  #draw(): void {
    const payload = this.#payload;
    const root = this.shadowRoot;
    if (payload === undefined || !root) return;
    const measured = this.#width ?? Math.floor(this.getBoundingClientRect().width);
    const width = measured > 0 ? measured : "tiers";
    const phone = phoneViewport?.matches ?? false;
    const refocus = this.#keepFocus(root);
    this.#paint(
      `<style>${blockStyles(payload, width, phone)}</style>${lateNotice(payload)}${renderBlock(payload, { width, phone, geographies: this.#geographies })}`,
    );
    this.#wirePicks(payload, root);
    this.#unmount = mount(root);
    refocus();
  }

  #keepFocus(root: ShadowRoot): () => void {
    const held = root.activeElement;
    if (held === null) return () => {};
    const tabIndex = held.getAttribute("tabindex");
    const key = held.closest<HTMLElement>("[data-hm-k]")?.dataset.hmK;
    const kind = held.getAttribute("data-hm-kind");
    const figure = held.closest("figure");
    const figureAt = figure === null ? -1 : [...root.querySelectorAll("figure")].indexOf(figure);
    const find = (): HTMLElement | SVGElement | null => {
      if (key !== undefined)
        return root.querySelector<HTMLElement>(`[data-hm-k="${CSS.escape(key)}"] .hm-pick-b`);
      if (held.id) return root.getElementById(held.id);
      if (kind === null || figureAt < 0) return null;
      const marks = root
        .querySelectorAll("figure")
        [figureAt]?.querySelectorAll<SVGElement>(`svg[data-hm-kind="${CSS.escape(kind)}"]`);
      return [...(marks ?? [])].find((svg) => svg.getBoundingClientRect().width > 0) ?? null;
    };
    return () => {
      const outside = document.activeElement;
      if (root.activeElement !== null) return;
      if (outside !== null && outside !== document.body && outside !== this) return;
      const target = find();
      if (target === null) return;
      if (tabIndex !== null && !target.hasAttribute("tabindex"))
        target.setAttribute("tabindex", tabIndex);
      target.focus({ preventScroll: true });
    };
  }

  #paint(html: string): void {
    if (!this.shadowRoot) return;
    this.#unmount?.();
    this.shadowRoot.innerHTML = html;
    this.#drawn = true;
  }

  #wirePicks(payload: BlockPayload, root: ShadowRoot): void {
    const offered = payload.block.pick;
    if (offered === undefined) return;
    const label = offered.label ?? offered.id.replaceAll("_", " ");
    const keys = offered.keys.filter((k): k is string => k !== null);
    wirePicks(
      {
        columns: [
          {
            id: offered.id,
            label,
            blocks: [payload.block.id],
            options: keys.map((key) => ({ key })),
          },
        ],
        has: (pick) => pick.id === offered.id && keys.includes(pick.key),
        choose: (pick, text) => this.#choose(pick, text),
      },
      root,
    );
    const key = this.scope()?.picksOf(this.dashboard)[offered.id];
    setPick(key === undefined ? undefined : { id: offered.id, key }, root);
  }

  #choose(pick: Pick | undefined, text: string): void {
    const scope = this.scope();
    if (scope) {
      scope.choose(this.dashboard, pick, this, text);
      return;
    }
    this.dispatchEvent(
      new CustomEvent("hatchmark-pick", {
        bubbles: true,
        composed: true,
        detail: {
          dashboard: this.dashboard,
          picks: pick ? { [this.dashboard]: { [pick.id]: pick.key } } : {},
          source: { block: this.block },
        },
      }),
    );
  }

  #state(detail: ChartState): void {
    this.dispatchEvent(
      new CustomEvent("hatchmark-state", { bubbles: true, composed: true, detail }),
    );
  }
}
