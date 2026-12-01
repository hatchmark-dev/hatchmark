import { wireKpiAbout } from "../../hatchmark/runtime/kpi-about.js";
import { redrawAll } from "../../hatchmark/runtime/marks.js";
import { mount } from "../../hatchmark/runtime/mount.js";
import { type Pick, setPick, wirePicks } from "../../hatchmark/runtime/picks.js";
import { blockStyles, renderBlock } from "../../hatchmark/src/render/block.js";
import type { Geographies } from "../../hatchmark/src/render/chart.js";
import type { BlockPayload } from "../../hatchmark/src/render/payload.js";
import { registerFonts } from "./fonts.js";
import { geographiesFor } from "./geo.js";
import type { HatchmarkScope } from "./scope.js";
import { failed, lateNotice, waiting } from "./shell.js";

/** A preset key, "first..last" with inclusive days, or the same days as an object. */
export type Period = string | { start: string; end: string };

/** Filter values by the page URL's filter ids. */
export type Filters = Record<string, string | readonly string[]>;

export interface ChartState {
  status: "loading" | "ready" | "error";
  error?: { code: string; message: string };
  build?: string;
}

export const Base = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

const charts = new Set<HatchmarkChart>();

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

const problemOf = (body: unknown, status: number) => {
  const first = (body as { diagnostics?: { code?: string; message?: string }[] } | null)
    ?.diagnostics?.[0];
  return {
    code: first?.code ?? `HTTP ${status}`,
    message: first?.message ?? "the server did not return a block",
  };
};

/** One Hatchmark block, fetched from serve's API or given as a payload, drawn at its own width. */
export class HatchmarkChart extends Base {
  static observedAttributes = ["block", "period", "endpoint", "theme"];

  #period: Period | undefined;
  #filters: Filters = {};
  #given: BlockPayload | undefined;
  #payload: BlockPayload | undefined;
  #geographies: Geographies = {};
  #request: AbortController | undefined;
  #observer: ResizeObserver | undefined;
  #frame = 0;
  #width: number | undefined;
  #drawn = false;
  #kpiWired = false;
  #ready = false;

  get block(): string {
    return this.getAttribute("block") ?? "";
  }
  set block(value: string) {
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
    this.#period = value;
    void this.load();
  }

  get filters(): Filters {
    return this.#filters;
  }
  set filters(value: Filters | undefined) {
    this.#filters = value ?? {};
    void this.load();
  }

  /** A payload fetched elsewhere: the chart draws it and does not fetch. */
  get payload(): BlockPayload | undefined {
    return this.#given ?? this.#payload;
  }
  set payload(value: BlockPayload | undefined) {
    this.#given = value;
    void this.load();
  }

  scope(): HatchmarkScope | null {
    return this.closest("hatchmark-scope");
  }

  attributeChangedCallback(name: string, before: string | null, after: string | null): void {
    if (before === after) return;
    if (name === "theme") retheme();
    else {
      if (name === "period") this.#period = after ?? undefined;
      void this.load();
    }
  }

  connectedCallback(): void {
    const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
    const rendered = root.querySelector(":scope > script[data-hm-payload]")?.textContent;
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
    if (rendered && this.#payload === undefined && this.#given === undefined) {
      this.#drawn = true;
      void this.#show(JSON.parse(rendered) as BlockPayload);
    } else void this.load();
  }

  disconnectedCallback(): void {
    this.#ready = false;
    charts.delete(this);
    this.#observer?.disconnect();
    this.#request?.abort();
    cancelAnimationFrame(this.#frame);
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
    const endpoint = this.scope()?.endpoint ?? this.getAttribute("endpoint");
    const dot = this.block.indexOf(".");
    if (!endpoint || dot < 1) return undefined;
    const params = new URLSearchParams();
    const period = this.#period;
    if (typeof period === "string") params.set("period", period);
    else if (period !== undefined) params.set("period", `${period.start}..${period.end}`);
    for (const [id, value] of Object.entries(this.#filters)) {
      for (const one of typeof value === "string" ? [value] : value) params.append(id, one);
    }
    for (const [id, key] of Object.entries(this.scope()?.picksOf(this.dashboard) ?? {}))
      params.set(id, key);
    const query = params.toString();
    const path = `dashboards/${encodeURIComponent(this.dashboard)}/blocks/${encodeURIComponent(this.block.slice(dot + 1))}`;
    return `${endpoint.replace(/\/+$/, "")}/${path}${query ? `?${query}` : ""}`;
  }

  /** Fetches the block again for the current filters and picks, or draws the given payload. */
  async load(): Promise<void> {
    if (!this.#ready) return;
    this.#request?.abort();
    if (this.#given !== undefined) return this.#show(this.#given);
    const url = this.#url();
    if (url === undefined) return;
    const request = new AbortController();
    this.#request = request;
    this.#state({ status: "loading" });
    if (this.#payload === undefined && !this.#drawn) this.#paint(waiting());
    try {
      const response = await fetch(url, { credentials: "include", signal: request.signal });
      const body: unknown = await response.json().catch(() => null);
      if (request.signal.aborted) return;
      if (!response.ok) {
        const error = problemOf(body, response.status);
        this.#payload = undefined;
        this.#paint(failed(error.code, error.message));
        this.#state({ status: "error", error });
        return;
      }
      await this.#show(body as BlockPayload);
    } catch (error) {
      if (request.signal.aborted) return;
      const problem = { code: "network", message: String((error as Error).message ?? error) };
      this.#paint(failed(problem.code, problem.message));
      this.#state({ status: "error", error: problem });
    }
  }

  async #show(payload: BlockPayload): Promise<void> {
    const geographies = await geographiesFor(payload);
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
    this.#paint(
      `<style>${blockStyles(payload, width)}</style>${lateNotice(payload)}${renderBlock(payload, { width, geographies: this.#geographies })}`,
    );
    this.#wirePicks(payload, root);
    if (!this.#kpiWired) wireKpiAbout(root);
    this.#kpiWired = true;
    mount(root);
  }

  #paint(html: string): void {
    if (!this.shadowRoot) return;
    this.shadowRoot.innerHTML = html;
    this.#drawn = true;
  }

  #wirePicks(payload: BlockPayload, root: ShadowRoot): void {
    const offered = payload.block.pick;
    if (offered === undefined) return;
    const label = offered.id.replaceAll("_", " ");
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
