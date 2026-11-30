import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { matchRegion } from "../geo/aliases.js";
import type { Project } from "../spec/index.js";
import type { DashboardData } from "./dashboard-data.js";
import { optionKey, type SelectValue } from "./params.js";
import { dayCubeQuery } from "./period-build.js";
import type { CombineData, PeriodData } from "./period-data.js";
import type { ExecutionContext, ParamBindings, PlannedQuery } from "./plan.js";
import { planDashboard, queryId, ROWS_MEASURE } from "./planner.js";
import { type DashboardExecutor, dataFailure, runDashboardBindings } from "./run.js";

/**
 * What a static page embeds so its segment and select filters work without a server: the
 * dashboard run once per combination of their choices, exactly as build runs it, so every number
 * is the executor's. Each state carries its own period data when the dashboard also has a period
 * filter. Plain JSON, deterministic for identical input.
 */
export const SEGMENT_DATA_VERSION = 1;

/** One choice of a select filter: its key (also its text) and the value bound for it. */
export interface SelectOption {
  key: string;
  value: SelectValue;
}

/** A select filter's choices: every value its column holds in the sources it filters. */
export interface SelectChoices {
  id: string;
  multiple: boolean;
  options: SelectOption[];
  /**
   * Some rows hold no option (null or empty text): "All" keeps them, every value checked leaves them
   * out. Without them, every value of a multiple select is "All".
   */
  blanks?: true;
}

export interface SegmentState {
  /** The segments on, in the filter's order. */
  selected: string[];
  /** The values bound to each select filter, by filter id; [] keeps every row. */
  select?: Record<string, SelectValue[]>;
  data: DashboardData;
  periods?: PeriodData;
}

export interface SegmentData {
  version: typeof SEGMENT_DATA_VERSION;
  /** The segment filter's id: its query parameter in the page URL. Absent without one. */
  filter?: string;
  /** The select filters' choices, in dashboard order. Absent without select filters. */
  selects?: SelectChoices[];
  /**
   * Every combination built ahead, by stateKey. With combine, a multiple select's built choices
   * are All and each value; a set of several values is computed in the browser.
   */
  states: Record<string, SegmentState>;
  combine?: CombineData;
}

/** The most combinations a page embeds; more would make a page too slow to build and load. */
export const MAX_FILTER_STATES = 256;

/** Above this many combinations build warns (HM4026): each one is a full run of the dashboard. */
export const QUIET_FILTER_STATES = 16;

const CHOICE_FIXES =
  "filter on a column with fewer values, or split the page into dashboards with fewer filters";

const COMBINATION_FIXES =
  "filter on a column with fewer values, use a single select instead of multiple: true, or split the page into dashboards with fewer filters";

/** A combination's key: the segments on, in the filter's order, joined by commas; "" for none. */
export function segmentKey(selected: readonly string[], order: readonly string[]): string {
  return order.filter((name) => selected.includes(name)).join(",");
}

/**
 * A combination's key in SegmentData.states: the segment key alone on a dashboard without select
 * filters, else the JSON of each select filter's chosen keys (in option order) and the segment key.
 */
export function stateKey(selects: readonly (readonly string[])[], segments: string): string {
  return selects.length === 0 ? segments : JSON.stringify([...selects, segments]);
}

const TYPE_ORDER = { boolean: 0, number: 1, string: 2 } as const;

function compareOptions(locale: string): (a: SelectOption, b: SelectOption) => number {
  const supported = Intl.Collator.supportedLocalesOf(locale).length > 0;
  const text = new Intl.Collator(supported ? locale : "en-US", { numeric: true }).compare;
  return (a, b) => {
    const ta = typeof a.value;
    const tb = typeof b.value;
    if (ta !== tb) {
      return TYPE_ORDER[ta as keyof typeof TYPE_ORDER] - TYPE_ORDER[tb as keyof typeof TYPE_ORDER];
    }
    if (ta === "string") return text(a.key, b.key) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return Number(a.value) - Number(b.value);
  };
}

/**
 * The choices of each select filter the page shows: the distinct values of its column in every
 * source it filters, over all rows, plus its default's values when no row holds them. Nulls and
 * empty text are left out (they show under "All" only). Values naming one map region share an
 * option bound to the region's name, which keeps every spelling of it.
 */
async function selectChoices(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  base: DashboardData,
): Promise<{ selects: SelectChoices[]; mixed: string[]; diagnostics: Diagnostic[] }> {
  const shown = base.selectFilters ?? [];
  if (shown.length === 0) return { selects: [], mixed: [], diagnostics: [] };
  const { plan, diagnostics } = planDashboard(project, dashboard);
  if (plan === undefined) return { selects: [], mixed: [], diagnostics };
  const context: ExecutionContext = {
    asOf: base.asOf,
    timezone: base.timezone,
    anchors: base.anchors,
    bindings: {},
  };
  const compare = compareOptions(base.locale);
  const selects: SelectChoices[] = [];
  const mixed: string[] = [];
  for (const filter of shown) {
    const param = plan.params.find((p) => p.kind === "select" && p.id === filter.id);
    if (param?.kind !== "select") continue;
    const options = new Map<string, SelectOption>();
    const types = new Set<string>(param.default.map((value) => typeof value));
    let empty = false;
    let blank = false;
    const add = (value: unknown) => {
      if (value === "") {
        empty = true;
        return;
      }
      if (
        typeof value === "number"
          ? !Number.isFinite(value)
          : typeof value !== "string" && typeof value !== "boolean"
      ) {
        blank = true;
        return;
      }
      types.add(typeof value);
      const key = optionKey(value as SelectValue, param.geos);
      if (options.has(key)) return;
      options.set(key, { key, value: key === String(value) ? (value as SelectValue) : key });
    };
    for (const source of param.sources) {
      const read = plan.queries.find((q) => q.source === source);
      if (read === undefined) continue;
      const shape: Omit<PlannedQuery, "id"> = {
        source,
        input: read.input,
        measures: [ROWS_MEASURE],
        dimensions: [{ kind: "column", column: param.column }],
        groupingSets: [[0]],
        window: { range: "all_time", shift: "none" },
        params: [],
      };
      try {
        const result = await executor.execute({ id: queryId(shape), ...shape }, context);
        for (const row of result.rows) add(row[0]);
      } catch (error) {
        return {
          selects: [],
          mixed: [],
          diagnostics: [
            dataFailure(
              `reading the values of filter "${filter.id}" from source "${source}" failed: `,
              error,
            ),
          ],
        };
      }
    }
    for (const value of param.default) {
      const key = optionKey(value, param.geos);
      if (!options.has(key)) options.set(key, { key, value });
    }
    if (types.size > 1) mixed.push(filter.id);
    selects.push({
      id: filter.id,
      multiple: param.multiple,
      options: [...options.values()].sort(compare),
      ...(param.multiple && (blank || (empty && !options.has("")))
        ? { blanks: true as const }
        : {}),
    });
  }
  return { selects, mixed, diagnostics: [] };
}

function subsets<T>(items: readonly T[]): T[][] {
  return Array.from({ length: 2 ** items.length }, (_, mask) =>
    items.filter((_, i) => Math.floor(mask / 2 ** i) % 2 === 1),
  );
}

/**
 * Runs the dashboard for every combination of its segment filter's segments and its select
 * filters' choices: "All" and each value for a single select and for a multiple one whose sets of
 * values can be added up from day cubes (combined, see CombineData), else every set of values of a
 * multiple one. Every value at once is "All" unless some rows hold no value (SelectChoices.blanks).
 * base is the page's own data, reused for the combination it shows; page is the data to show
 * instead when base lists every value of a multiple select that is "All". Undefined data when the dashboard has
 * neither filter. Errors of any combination are returned, and HM4025 when the
 * combinations are more than MAX_FILTER_STATES; warnings of other combinations are left out, since
 * the page shows base first.
 */
export async function runSegmentData(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  base: DashboardData,
  now?: Date,
): Promise<{
  data?: SegmentData;
  page?: DashboardData;
  combined?: string[];
  diagnostics: Diagnostic[];
}> {
  const file = project.dashboards.get(dashboard);
  const filter = file?.spec?.filters?.find((f) => f.type === "segment");
  const segment = filter !== undefined && base.segmentFilter !== undefined ? filter : undefined;
  if (segment === undefined && (base.selectFilters ?? []).length === 0) return { diagnostics: [] };
  const choices = await selectChoices(project, dashboard, executor, base);
  if (choices.diagnostics.length > 0) return { diagnostics: choices.diagnostics };
  const { selects, mixed } = choices;
  const order = segment?.segments ?? [];
  const { plan } = planDashboard(project, dashboard);
  const sharesRegion = (s: SelectChoices) => {
    const param = plan?.params.find((p) => p.kind === "select" && p.id === s.id);
    const owners = new Map<string, string>();
    for (const geo of param?.kind === "select" ? (param.geos ?? []) : [])
      for (const option of s.options) {
        const match = matchRegion(geo, option.value);
        if (match.kind !== "matched" && match.kind !== "not_drawn") continue;
        const region = `${geo} ${match.id}`;
        const owner = owners.get(region);
        if (owner !== undefined && owner !== option.key) return true;
        owners.set(region, option.key);
      }
    return false;
  };
  const combined = selects
    .filter(
      (s) =>
        s.multiple &&
        !mixed.includes(s.id) &&
        !sharesRegion(s) &&
        plan?.queries.every(
          (q) =>
            !q.params.some((p) => p.kind === "select" && p.id === s.id) ||
            dayCubeQuery(q, [s.id]) !== undefined,
        ),
    )
    .map((s) => s.id);
  const whole = (s: SelectChoices, chosen: readonly SelectOption[]) =>
    s.multiple && s.blanks === undefined && chosen.length > 0 && chosen.length === s.options.length;
  const choiceCounts = selects.map((s) => {
    const all = s.multiple && s.blanks === undefined && s.options.length > 0 ? 1 : 0;
    if (combined.includes(s.id)) return s.options.length + 1 - (s.options.length === 1 ? all : 0);
    return s.multiple ? 2 ** s.options.length - all : s.options.length + 1;
  });
  const fixes =
    combined.length === selects.filter((s) => s.multiple).length ? CHOICE_FIXES : COMBINATION_FIXES;
  const total = choiceCounts.reduce((n, count) => n * count, 2 ** order.length);
  const widest = selects[choiceCounts.indexOf(Math.max(...choiceCounts))]?.id;
  const at = file?.spec?.filters?.findIndex((f) => f.type === "select" && f.id === widest) ?? -1;
  const pointer = at >= 0 ? `/filters/${at}` : "";
  const counts = [
    ...selects.map((s, i) => `"${s.id}" ${s.options.length} values (${choiceCounts[i]} choices)`),
    ...(order.length > 0 ? [`${2 ** order.length} segment combinations`] : []),
  ].join(", ");
  const combinationsDiagnostic = (heavy: boolean): Diagnostic => ({
    code: heavy ? "HM4025" : "HM4026",
    severity: heavy ? "error" : "warning",
    message: heavy
      ? `dashboard "${dashboard}" would build ${total} filter combinations, more than ${MAX_FILTER_STATES} (${counts}); ${fixes}`
      : `dashboard "${dashboard}" builds ${total} states, ${total} times the work and data of one page (${counts}); ${fixes}`,
    ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
    help: "a page computes every combination ahead so each choice is exact: a select of n values has n + 1 choices (All and each value; a multiple select adds up other sets of values in the browser), a multiple select whose sets cannot be added up 2^n (All and every set), and the filters multiply",
    docs: docsCommand(heavy ? "HM4025" : "HM4026"),
  });
  if (total > MAX_FILTER_STATES) return { diagnostics: [combinationsDiagnostic(true)] };
  const lists: SelectOption[][][] = selects.map((s) =>
    (s.multiple && !combined.includes(s.id)
      ? subsets(s.options)
      : [[], ...s.options.map((o) => [o])]
    ).filter((set) => !whole(s, set)),
  );
  type Combination = { select: SelectOption[][]; segments: string[] };
  let combinations: Combination[] = subsets(order).map((segments) => ({ select: [], segments }));
  for (const list of lists) {
    combinations = combinations.flatMap((c) =>
      list.map((chosen) => ({ select: [...c.select, chosen], segments: c.segments })),
    );
  }
  const keyOf = (c: Combination) =>
    stateKey(
      c.select.map((chosen) => chosen.map((o) => o.key)),
      segmentKey(c.segments, order),
    );
  const chosenByBase = selects.map((s) => {
    const on = base.selectFilters?.find((f) => f.id === s.id)?.selected ?? [];
    return s.options.filter((o) => on.includes(o.key));
  });
  const shownSelect = chosenByBase.map((chosen, i) =>
    selects[i] !== undefined && whole(selects[i], chosen) ? [] : chosen,
  );
  const reuse = shownSelect.every((chosen, i) => chosen.length === chosenByBase[i]?.length);
  const shownSegments = base.segmentFilter?.selected ?? [];
  const shown = keyOf({ select: shownSelect, segments: shownSegments });
  const pending = combinations.filter((c) => !reuse || keyOf(c) !== shown);
  const bindings = (c: Combination): ParamBindings => ({
    ...(segment ? { [segment.id]: c.segments } : {}),
    ...Object.fromEntries(selects.map((s, i) => [s.id, (c.select[i] ?? []).map((o) => o.value)])),
  });
  const selectOf = (c: Combination) =>
    selects.length === 0
      ? {}
      : {
          select: Object.fromEntries(
            selects.map((s, i) => [s.id, (c.select[i] ?? []).map((o) => o.value)]),
          ),
        };
  const runs = await runDashboardBindings(project, dashboard, executor, pending.map(bindings), now);
  const diagnostics: Diagnostic[] = [];
  const states: Record<string, SegmentState> = reuse
    ? {
        [shown]: {
          selected: shownSegments,
          ...selectOf({ select: shownSelect, segments: shownSegments }),
          data: base,
        },
      }
    : {};
  pending.forEach((c, i) => {
    const run = runs[i];
    diagnostics.push(...(run?.diagnostics ?? []).filter((d) => d.severity === "error"));
    if (run?.data) states[keyOf(c)] = { selected: c.segments, ...selectOf(c), data: run.data };
  });
  if (diagnostics.length > 0) return { diagnostics };
  if (total > QUIET_FILTER_STATES) diagnostics.push(combinationsDiagnostic(false));
  const sorted = Object.fromEntries(
    Object.entries(states).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return {
    data: {
      version: SEGMENT_DATA_VERSION,
      ...(segment ? { filter: segment.id } : {}),
      ...(selects.length > 0 ? { selects } : {}),
      states: sorted,
    },
    ...(!reuse && states[shown] ? { page: states[shown].data } : {}),
    ...(combined.length > 0 ? { combined } : {}),
    diagnostics,
  };
}

/** The filter values a combination binds, for running it again (its period presets). */
export function stateBindings(data: SegmentData, state: SegmentState): ParamBindings {
  return { ...(data.filter ? { [data.filter]: state.selected } : {}), ...(state.select ?? {}) };
}
