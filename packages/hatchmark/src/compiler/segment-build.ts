import type { BlockData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import type { SelectChoices, SelectOption } from "@hatchmark/render/select.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { matchRegion } from "../geo/aliases.js";
import { type Project, sameColumn } from "../spec/index.js";
import { compareNumerals, exactNumberType, misreadNumber } from "../spec/select-default.js";
import { columnLabel, pickValues } from "./assemble.js";
import { columnKind } from "./crossfilter.js";
import { optionKey, type SelectValue } from "./params.js";
import { dayCubeQuery } from "./period-build.js";
import type { CombineData, CustomRangeData, PeriodData } from "./period-data.js";
import { pickHasRows } from "./pick-rows.js";
import type { ExecutionContext, ParamBindings, PlannedQuery } from "./plan.js";
import { planDashboard, queryId, ROWS_MEASURE } from "./planner.js";
import {
  blockingErrors,
  type DashboardExecutor,
  dataFailure,
  runDashboardBindings,
} from "./run.js";

/**
 * What a static page embeds so its segment and select filters work without a server: the
 * dashboard run once per combination of their choices, exactly as build runs it, so every number
 * is the executor's. Each state carries its own period data when the dashboard also has a period
 * filter. Plain JSON, deterministic for identical input.
 */
export type { SelectChoices, SelectOption };

export const SEGMENT_DATA_VERSION = 1;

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
  /**
   * The category columns a reader can pick a value of in the page's blocks. Picking one keeps the
   * other filters. Absent when no block offers a pick.
   */
  crossfilter?: CrossfilterChoices[];
  /** By crossKey: each built combination of the other filters with one value picked. */
  picks?: Record<string, PickState>;
}

/** The most values a column's blocks may show on a page for the column to offer a pick. */
export const MAX_PICK_VALUES = 64;

/**
 * A combination of the other filters (stateKey, the first item of its crossKey) with one value
 * picked, kept as the blocks whose data differs from that combination's state: by "" for the data
 * the page shows first, absent when it equals the preset the page shows, and by each preset's key.
 * Every other block, and every other field of the data, is the combination's. custom is the
 * pick's custom-range data as its queries, the other fields that differ from the combination's,
 * and the cubes that differ or are its own; the rest is the combination's. Absent when the pick
 * has none.
 */
export interface PickState {
  selected: string[];
  select?: Record<string, SelectValue[]>;
  blocks: Record<string, BlockData[]>;
  custom?: Partial<CustomRangeData>;
}

/** A category column whose values a reader can pick in the page's blocks (crossfilterColumns). */
export interface CrossfilterChoices {
  /** The filter's id: its query parameter in the page URL, and BlockCommon.pick.id. */
  id: string;
  /** The column as text, such as "Channel". */
  label: string;
  /** The blocks that draw the column's categories; they keep all of them when one is picked. */
  blocks: string[];
  /** Every value some combination of the other filters has a state for, sorted. */
  options: SelectOption[];
}

/** The key in SegmentData.states of a combination (stateKey) with one category of a column picked. */
export function crossKey(state: string, id: string, key: string): string {
  return JSON.stringify([state, id, key]);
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

export function compareOptions(
  locale: string,
  numeric = false,
): (a: SelectOption, b: SelectOption) => number {
  const supported = Intl.Collator.supportedLocalesOf(locale).length > 0;
  const text = new Intl.Collator(supported ? locale : "en-US", { numeric: true }).compare;
  return (a, b) => {
    const ta = typeof a.value;
    const tb = typeof b.value;
    if (numeric && ta !== "boolean" && tb !== "boolean") {
      const order = compareNumerals(String(a.value), String(b.value));
      if (order) return order;
    }
    if (ta !== tb) {
      const order =
        TYPE_ORDER[ta as keyof typeof TYPE_ORDER] - TYPE_ORDER[tb as keyof typeof TYPE_ORDER];
      if (ta === "boolean" || tb === "boolean") return order;
      return compareNumerals(String(a.value), String(b.value)) || order;
    }
    if (ta === "string") return text(a.key, b.key) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return Number(a.value) - Number(b.value);
  };
}

/**
 * HM3007 for each listed option of a select filter that names the same map region as an earlier
 * one under another spelling, since both would fall under one choice. Only filters a planned block
 * reads are checked, and none whose id another filter repeats. Errors in other dashboards don't stop
 * it; errors in this one do, as they stop its build.
 */
export function repeatedRegionOptions(project: Project, dashboard: string): Diagnostic[] {
  const file = project.dashboards.get(dashboard);
  if (file === undefined || blockingErrors(project, dashboard).length > 0) return [];
  const { plan } = planDashboard(project, dashboard);
  if (plan === undefined) return [];
  const read = new Set(plan.queries.flatMap((q) => q.params.map((p) => p.id)));
  const ids = (file.spec?.filters ?? []).map((f) => f.id);
  return plan.params.flatMap((param) => {
    if (
      param.kind !== "select" ||
      param.options === undefined ||
      param.geos === undefined ||
      !read.has(param.id) ||
      ids.indexOf(param.id) !== ids.lastIndexOf(param.id)
    )
      return [];
    const at = ids.indexOf(param.id);
    const firsts = new Map<string, SelectValue>();
    return param.options.flatMap((value, j): Diagnostic[] => {
      const key = optionKey(value, param.geos);
      const first = firsts.get(key);
      if (first === undefined) {
        firsts.set(key, value);
        return [];
      }
      if (String(first) === String(value)) return [];
      const pointer = `/filters/${at}/options/${j}`;
      return [
        {
          code: "HM3007",
          severity: "error",
          message: `option ${JSON.stringify(value)} of filter "${param.id}" names the same region as ${JSON.stringify(first)}, so it would offer one choice twice`,
          file: file.file,
          pointer,
          ...file.document.locationOf(pointer),
          help: "list each region once",
          docs: docsCommand("HM3007"),
        },
      ];
    });
  });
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
): Promise<{
  selects: SelectChoices[];
  mixed: string[];
  unmatched: Diagnostic[];
  diagnostics: Diagnostic[];
}> {
  const shown = base.selectFilters ?? [];
  if (shown.length === 0 || base.asOf === undefined) {
    return { selects: [], mixed: [], unmatched: [], diagnostics: [] };
  }
  const { plan, diagnostics } = planDashboard(project, dashboard);
  if (plan === undefined) return { selects: [], mixed: [], unmatched: [], diagnostics };
  const file = project.dashboards.get(dashboard);
  const unmatched: Diagnostic[] = [];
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
    const types = new Set<string>();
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
          unmatched: [],
          diagnostics: [
            dataFailure(
              `reading the values of filter "${filter.id}" from source "${source}" failed: `,
              error,
            ),
          ],
        };
      }
    }
    const index = file?.spec?.filters?.findIndex((f) => f.id === filter.id) ?? -1;
    const text =
      types.size === 1 &&
      types.has("string") &&
      param.sources.every((source) => columnKind(project, source, param.column) !== "number");
    const typed = param.sources.map(
      (source) =>
        project.columnTypes.get(source)?.find((c) => sameColumn(c.name, param.column))?.type,
    );
    const exact = typed.some(exactNumberType);
    const uuid = typed.includes("UUID");
    const misread =
      file && (text || exact)
        ? misreadNumber(file, index, param, text ? "text" : "exact")
        : undefined;
    if (misread?.severity === "error")
      return { selects: [], mixed: [], unmatched: [], diagnostics: [misread] };
    if (misread !== undefined) unmatched.push(misread);
    const held = [...options.keys()];
    const matched = new Set<string>();
    if (exact) {
      for (const value of [...(param.options ?? []), ...param.default]) {
        const key = optionKey(value, param.geos);
        if (options.has(key) || matched.has(key) || typeof value === "boolean") continue;
        for (const source of param.sources) {
          const read = plan.queries.find((q) => q.source === source);
          if (read === undefined) continue;
          const shape: Omit<PlannedQuery, "id"> = {
            source,
            input: read.input,
            measures: [ROWS_MEASURE],
            dimensions: [],
            groupingSets: [[]],
            window: { range: "all_time", shift: "none" },
            params: [],
            where: [{ column: param.column, op: "eq", value }],
          };
          const result = await executor.execute({ id: queryId(shape), ...shape }, context);
          if (Number(result.rows[0]?.[0] ?? 0) > 0) matched.add(key);
        }
      }
    }
    const holds = (key: string) =>
      options.has(key) || matched.has(key) || (uuid && options.has(key.toLowerCase()));
    if (param.options !== undefined) {
      const at = index;
      const listed = new Map<string, SelectOption>();
      param.options.forEach((value, j) => {
        const key = optionKey(value, param.geos);
        if (listed.has(key)) return;
        listed.set(key, { key, value: options.get(key)?.value ?? (text ? String(value) : value) });
        if (holds(key)) return;
        const pointer = `/filters/${at}/options/${j}`;
        unmatched.push({
          code: "HM4028",
          severity: "warning",
          message: `option ${JSON.stringify(value)} of filter "${filter.id}" matches no row of column "${param.column}", so the page shows no data for it`,
          ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
          help: `write it as the column holds it${
            options.size > 0
              ? `, such as ${[...options.keys()]
                  .slice(0, 3)
                  .map((k) => JSON.stringify(k))
                  .join(", ")}`
              : ""
          }, or remove it`,
          docs: docsCommand("HM4028"),
        });
      });
      selects.push({
        id: filter.id,
        multiple: param.multiple,
        options: [...listed.values()],
        listed: true,
      });
      continue;
    }
    param.default.forEach((written, j) => {
      const value = text ? String(written) : written;
      types.add(typeof value);
      const key = optionKey(value, param.geos);
      if (options.has(key)) return;
      const equivalent = holds(key);
      options.set(key, { key, value });
      if (equivalent) return;
      const pointer = `/filters/${index}/default${Array.isArray(file?.spec?.filters?.[index]?.default) ? `/${j}` : ""}`;
      unmatched.push({
        code: "HM4099",
        severity: "warning",
        message: `default ${JSON.stringify(written)} of filter "${filter.id}" matches no row of column "${param.column}", so the page opens with no data`,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help: `write it as the column holds it${
          held.length > 0
            ? `, such as ${held
                .slice(0, 3)
                .map((k) => JSON.stringify(k))
                .join(", ")}`
            : ""
        }, or remove it`,
        docs: docsCommand("HM4099"),
      });
    });
    if (types.size > 1) mixed.push(filter.id);
    selects.push({
      id: filter.id,
      multiple: param.multiple,
      options: [...options.values()].sort(exact ? compareOptions(base.locale, true) : compare),
      ...(param.multiple && (blank || (empty && !options.has("")))
        ? { blanks: true as const }
        : {}),
    });
  }
  return { selects, mixed, unmatched, diagnostics: [] };
}

function negativeShareWarnings(diagnostics: readonly Diagnostic[] | undefined): Diagnostic[] {
  return (diagnostics ?? []).filter((d) => d.code === "HM4061");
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
  const repeated = repeatedRegionOptions(project, dashboard);
  if (repeated.length > 0) return { diagnostics: repeated };
  const choices = await selectChoices(project, dashboard, executor, base);
  if (choices.diagnostics.length > 0) return { diagnostics: choices.diagnostics };
  const { selects, mixed, unmatched } = choices;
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
        s.listed === undefined &&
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
    s.multiple &&
    s.listed === undefined &&
    s.blanks === undefined &&
    chosen.length > 0 &&
    chosen.length === s.options.length;
  const choiceCounts = selects.map((s) => {
    if (s.listed) return s.multiple ? 2 ** s.options.length - 1 : s.options.length;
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
    s.listed
      ? s.multiple
        ? subsets(s.options).filter((set) => set.length > 0)
        : s.options.map((o) => [o])
      : (s.multiple && !combined.includes(s.id)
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
  const runs = await runDashboardBindings(
    project,
    dashboard,
    executor,
    pending.map(bindings),
    now,
    { textFit: false },
  );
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
  const warnings: Diagnostic[] = [];
  pending.forEach((c, i) => {
    const run = runs[i];
    diagnostics.push(...(run?.diagnostics ?? []).filter((d) => d.severity === "error"));
    warnings.push(...negativeShareWarnings(run?.diagnostics));
    if (run?.data) states[keyOf(c)] = { selected: c.segments, ...selectOf(c), data: run.data };
  });
  if (diagnostics.length > 0) return { diagnostics };
  diagnostics.push(...unmatched, ...warnings);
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

/**
 * Adds to a page the states of the values a reader can pick in a block, for each built combination
 * of the page's other filters: the dashboard run with that value bound to the column's crossfilter
 * filter, completed (its period presets) by complete. The values are those the picking blocks show
 * in the combination at any preset, then those they show once another value is picked, until none
 * is new. A column whose filter reaches no other block offers no pick. Each pick keeps only the
 * blocks that differ from its combination's (PickState). Columns go in by their number of states,
 * fewest first, while the page stays within MAX_FILTER_STATES states and its picks within room
 * bytes; a column past either is left out with an HM4027 warning. A column whose blocks show more
 * than MAX_PICK_VALUES values offers no pick, without a warning. Values that only another pick
 * shows go in while both hold; past room they are left out without a warning, and past
 * MAX_FILTER_STATES with an HM4027 warning per column. Their rows show without a pick. segments
 * is the page's SegmentData, undefined without other filters; page is the data and presets it
 * shows then.
 */
export async function runCrossfilterStates(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  segments: SegmentData | undefined,
  page: { data: DashboardData; periods?: PeriodData },
  room: number,
  complete: (pages: { state: SegmentState; bindings: ParamBindings }[]) => Promise<Diagnostic[][]>,
  now?: Date,
): Promise<{ data?: SegmentData; diagnostics: Diagnostic[] }> {
  const unchanged = { ...(segments ? { data: segments } : {}), diagnostics: [] };
  const { plan } = planDashboard(project, dashboard);
  if (plan === undefined) return unchanged;
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const params = plan.params.flatMap((param) =>
    param.kind === "select" &&
    param.crossfilter !== undefined &&
    plan.blocks.some(
      (b) =>
        param.crossfilter?.includes(b.blockId) !== true &&
        b.queryIds.some((id) => queries.get(id)?.params.some((q) => q.id === param.id)),
    )
      ? [param]
      : [],
  );
  if (params.length === 0) return unchanged;
  const headers: [string, SegmentState][] = segments
    ? Object.entries(segments.states)
    : [["", { selected: [], data: page.data, ...(page.periods ? { periods: page.periods } : {}) }]];
  const file = project.dashboards.get(dashboard);
  type Candidate = { header: string; state: SegmentState; id: string; option: SelectOption };
  const shownIn = (
    header: string,
    state: SegmentState,
    shown: SegmentState,
    ids: readonly string[],
  ): Candidate[] =>
    [shown.data, ...Object.values(shown.periods?.presets ?? {})].flatMap((view) =>
      view.blocks.flatMap((block) => {
        const pick = block.pick;
        const values = pickValues(block);
        if (pick === undefined || values === undefined || !ids.includes(pick.id)) return [];
        return pick.keys.flatMap((key, i) => {
          const value = values[i];
          return key === null || value === null || value === undefined
            ? []
            : [
                {
                  header,
                  state,
                  id: pick.id,
                  option: { key, value: key === String(value) ? value : key },
                },
              ];
        });
      }),
    );
  const picks: Record<string, PickState> = {};
  const tried = new Set<string>();
  const unique = (list: Candidate[]) => {
    const out = new Map<string, Candidate>();
    for (const c of list) {
      const key = crossKey(c.header, c.id, c.option.key);
      if (!out.has(key) && picks[key] === undefined && !tried.has(key)) out.set(key, c);
    }
    return [...out.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  };
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const warnings: Diagnostic[] = [];
  const pickWarnings = new Map<string, Diagnostic[]>();
  let used = segments ? 0 : bytes(Object.fromEntries(headers));
  let ran = 0;
  const build = async (batch: [string, Candidate][]) => {
    ran += batch.length;
    const bindings = batch.map(([, c]) => ({
      ...(segments ? stateBindings(segments, c.state) : {}),
      [c.id]: [c.option.value],
    }));
    const runs = await runDashboardBindings(project, dashboard, executor, bindings, now, {
      textFit: false,
    });
    const errors: Diagnostic[] = [];
    const built: [string, Candidate, SegmentState, ParamBindings][] = [];
    for (const [i, [key, c]] of batch.entries()) {
      const run = runs[i];
      errors.push(...(run?.diagnostics ?? []).filter((d) => d.severity === "error"));
      pickWarnings.set(key, negativeShareWarnings(run?.diagnostics));
      if (run?.data === undefined) continue;
      const state: SegmentState = {
        selected: c.state.selected,
        select: { ...(c.state.select ?? {}), [c.id]: [c.option.value] },
        data: run.data,
      };
      built.push([key, c, state, bindings[i] ?? {}]);
    }
    const completed = await complete(built.map(([, , state, b]) => ({ state, bindings: b })));
    completed.forEach((found, j) => {
      const key = built[j]?.[0] ?? "";
      errors.push(...found.filter((d) => d.severity === "error"));
      pickWarnings.set(key, [...(pickWarnings.get(key) ?? []), ...negativeShareWarnings(found)]);
    });
    return { errors, built: built.map(([key, c, state]) => [key, c, state] as const) };
  };
  const full: { c: Candidate; state: SegmentState }[] = [];
  const keep = (key: string, c: Candidate, state: SegmentState, size?: number) => {
    const pick = pickState(c.state, state);
    used += size ?? bytes(pick);
    picks[key] = pick;
    warnings.push(...(pickWarnings.get(key) ?? []));
    full.push({ c, state });
  };
  const fits = (c: Candidate, state: SegmentState) =>
    used + bytes(pickState(c.state, state)) <= room;
  const megabytes = (n: number) => (n / 1_000_000).toFixed(2);
  const diagnostics: Diagnostic[] = [];
  const located = (id: string) => {
    const pointer = plan.blocks.find((b) => b.blockId === id)?.pointer ?? "";
    return file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {};
  };
  const cutWarning = (param: (typeof params)[number], message: string): Diagnostic => ({
    code: "HM4027",
    severity: "warning",
    message,
    ...located(param.crossfilter?.[0] ?? ""),
    help: `a page computes the other blocks ahead for every value a reader can pick; show fewer "${param.column}" values in those blocks (a limit), drop a header filter, or move blocks to another dashboard`,
    docs: docsCommand("HM4027"),
  });
  const blocksOf = (param: (typeof params)[number]) =>
    param.crossfilter?.map((b) => `"${b}"`).join(", ");
  const leftOut = (
    param: (typeof params)[number],
    values: number,
    states: number,
    why: string,
  ): Diagnostic =>
    cutWarning(
      param,
      `dashboard "${dashboard}" offers no pick of "${param.column}" in ${blocksOf(param)}: ${values} values${headers.length > 1 ? ` × ${headers.length} combinations of the other filters` : ""} would need ${states} more states, ${why}`,
    );
  const first = unique(
    headers.flatMap(([header, state]) =>
      shownIn(
        header,
        state,
        state,
        params.map((p) => p.id),
      ),
    ),
  );
  const columns = params
    .map((param) => ({ param, pending: first.filter(([, c]) => c.id === param.id) }))
    .sort(
      (a, b) =>
        a.pending.length - b.pending.length ||
        (a.param.id < b.param.id ? -1 : a.param.id > b.param.id ? 1 : 0),
    );
  const readers = (id: string) =>
    new Set(
      plan.blocks
        .filter((b) => b.queryIds.some((q) => queries.get(q)?.params.some((p) => p.id === id)))
        .map((b) => b.blockId),
    );
  type Built = readonly [string, Candidate, SegmentState];
  const sharedPicks = (id: string, pending: [string, Candidate][]) => {
    const selects = segments?.selects ?? [];
    if (selects.length === 0 || headers.some(([, s]) => s.periods?.custom !== undefined))
      return undefined;
    const own = readers(id);
    const free = selects.flatMap((s, i) => {
      const other = readers(s.id);
      return [...own].some((b) => other.has(b)) ? [] : [i];
    });
    if (free.length === 0) return undefined;
    const blocked = new Set(free.flatMap((i) => [...readers(selects[i]?.id ?? "")]));
    const groupOf = (header: string) =>
      JSON.stringify(
        (JSON.parse(header) as unknown[]).map((slot, i) => (free.includes(i) ? null : slot)),
      );
    const groups = new Map<string, [string, SegmentState][]>();
    for (const entry of headers) {
      const group = groupOf(entry[0]);
      groups.set(group, [...(groups.get(group) ?? []), entry]);
    }
    if ([...groups.values()].every((members) => members.length === 1)) return undefined;
    const runs: [string, Candidate][] = [];
    const add = (header: string, state: SegmentState, option: SelectOption) => {
      const key = crossKey(header, id, option.key);
      if (!runs.some(([k]) => k === key)) runs.push([key, { header, state, id, option }]);
    };
    for (const [group, [rep, ...others]] of groups) {
      if (rep === undefined) continue;
      for (const [, c] of pending) if (groupOf(c.header) === group) add(rep[0], rep[1], c.option);
      for (const [header, state] of others) {
        const probe = pending.find(([, c]) => c.header === header);
        if (probe !== undefined) add(header, state, probe[1].option);
      }
    }
    const text = (value: unknown) => JSON.stringify(value);
    const swap = (
      target: DashboardData | undefined,
      base: DashboardData | undefined,
      picked: DashboardData | undefined,
    ): DashboardData | undefined => {
      if (target === undefined || base === undefined || picked === undefined) return undefined;
      const count = base.blocks.length;
      if (target.blocks.length !== count || picked.blocks.length !== count) return undefined;
      const blocks: BlockData[] = [];
      for (const [i, before] of base.blocks.entries()) {
        const after = picked.blocks[i] as BlockData;
        const mine = target.blocks[i] as BlockData;
        if (after.id !== before.id || mine.id !== before.id) return undefined;
        if (text(after) === text(before)) blocks.push(mine);
        else if (blocked.has(before.id) || text(mine) !== text(before)) return undefined;
        else blocks.push(after);
      }
      return { ...target, blocks };
    };
    const derive = (
      c: Candidate,
      rep: SegmentState,
      picked: SegmentState,
    ): SegmentState | undefined => {
      if (picked.periods?.custom !== undefined) return undefined;
      const data = swap(c.state.data, rep.data, picked.data);
      if (data === undefined) return undefined;
      const select = { ...(c.state.select ?? {}), [id]: [c.option.value] };
      const periods = c.state.periods;
      if (periods === undefined)
        return picked.periods === undefined && rep.periods === undefined
          ? { selected: c.state.selected, select, data }
          : undefined;
      const keys = Object.keys(periods.presets);
      if (
        text(keys) !== text(Object.keys(rep.periods?.presets ?? {})) ||
        text(keys) !== text(Object.keys(picked.periods?.presets ?? {}))
      )
        return undefined;
      const presets: Record<string, DashboardData> = {};
      for (const key of keys) {
        const view = swap(
          periods.presets[key],
          rep.periods?.presets[key],
          picked.periods?.presets[key],
        );
        if (view === undefined) return undefined;
        presets[key] = view;
      }
      return { selected: c.state.selected, select, data, periods: { ...periods, presets } };
    };
    const copy = (column: readonly Built[]): Built[] | undefined => {
      const ran = new Map(column.map((b) => [b[0], b]));
      const copies: Built[] = [];
      for (const [group, [rep]] of groups) {
        if (rep === undefined) continue;
        for (const [key, c] of pending) {
          if (groupOf(c.header) !== group) continue;
          const source = ran.get(crossKey(rep[0], id, c.option.key));
          if (source === undefined) return undefined;
          const state = derive(c, rep[1], source[2]);
          if (state === undefined) return undefined;
          const real = ran.get(key);
          pickWarnings.set(key, pickWarnings.get(source[0]) ?? []);
          if (real === undefined) copies.push([key, c, state]);
          else if (text(pickState(c.state, real[2])) !== text(pickState(c.state, state)))
            return undefined;
        }
      }
      return copies;
    };
    return { runs, copy };
  };
  const live: typeof params = [];
  let refused = 0;
  const built = () => headers.length + ran - refused;
  for (const { param, pending } of columns) {
    if (pending.length === 0) continue;
    const values = new Set(pending.map(([, c]) => c.option.key)).size;
    if (values > MAX_PICK_VALUES) continue;
    const states = built();
    const offer = sharedPicks(param.id, pending);
    const under = (n: number) => states + n <= MAX_FILTER_STATES;
    const worst = new Set([...(offer?.runs ?? []), ...pending].map(([key]) => key)).size;
    const shared =
      offer !== undefined &&
      offer.runs.length < pending.length &&
      (under(worst) || !under(pending.length))
        ? offer
        : undefined;
    const runs = shared?.runs ?? pending;
    if (states + runs.length > MAX_FILTER_STATES) {
      diagnostics.push(
        leftOut(
          param,
          values,
          runs.length,
          `past the ${MAX_FILTER_STATES} a page builds (it has ${states})`,
        ),
      );
      continue;
    }
    const [sample, ...rest] = runs;
    if (sample === undefined) continue;
    const probe = await build([sample]);
    if (probe.errors.length > 0) return { diagnostics: probe.errors };
    const [first] = probe.built;
    if (first === undefined) continue;
    const tooLarge = (size: number) =>
      leftOut(
        param,
        values,
        runs.length,
        `about ${megabytes(size)} MB of data, past the ${megabytes(Math.max(0, room - used))} MB the page has left for picks`,
      );
    const estimate = bytes(pickState(first[1].state, first[2])) * runs.length;
    if (used + estimate > room) {
      refused += 1;
      diagnostics.push(tooLarge(estimate));
      continue;
    }
    const done = await build(rest);
    if (done.errors.length > 0) return { diagnostics: done.errors };
    let column: (typeof done.built)[number][] = [first, ...done.built];
    let copies: (typeof done.built)[number][] = [];
    if (shared !== undefined) {
      const copied = shared.copy(column);
      if (copied === undefined) {
        const ran = new Set(column.map(([key]) => key));
        const left = pending.filter(([key]) => !ran.has(key));
        if (built() + left.length > MAX_FILTER_STATES) {
          diagnostics.push(
            leftOut(
              param,
              values,
              pending.length,
              `past the ${MAX_FILTER_STATES} a page builds (it has ${built()})`,
            ),
          );
          continue;
        }
        const more = await build(left);
        if (more.errors.length > 0) return { diagnostics: more.errors };
        column = [...column, ...more.built];
      } else copies = copied;
      const wanted = new Set(pending.map(([key]) => key));
      column = column.filter(([key]) => wanted.has(key));
    }
    const size =
      column.reduce((sum, [, c, state]) => sum + bytes(pickState(c.state, state)), 0) +
      copies.reduce((sum, [key]) => sum + bytes({ like: key }), 0);
    if (used + size > room) {
      diagnostics.push(tooLarge(size));
      continue;
    }
    for (const b of column) keep(...b);
    for (const b of copies) keep(...b, bytes({ like: b[0] }));
    live.push(param);
  }
  const ids = live.map((p) => p.id);
  const hiddenIn = (header: string, state: SegmentState): Candidate[] => {
    const offered = new Map<string, { id: string; option: SelectOption }>();
    for (const [key, pick] of Object.entries(picks)) {
      const [, id, option] = JSON.parse(key) as [string, string, string];
      const value = pick.select?.[id]?.[0];
      if (value !== undefined)
        offered.set(JSON.stringify([id, option]), { id, option: { key: option, value } });
    }
    const views = [state.data, ...Object.values(state.periods?.presets ?? {})].map((view) =>
      view.blocks.flatMap((block) => (block.pick ? [block.pick] : [])),
    );
    return [...offered.values()].flatMap(({ id, option }) =>
      views.some((shown) => pickHasRows(shown, { id, key: option.key }) === true)
        ? [{ header, state, id, option }]
        : [],
    );
  };
  const survivors = () => headers.flatMap(([header, state]) => hiddenIn(header, state));
  let revealed = unique([
    ...full.flatMap(({ c, state }) =>
      shownIn(
        c.header,
        c.state,
        state,
        ids.filter((other) => other !== c.id),
      ),
    ),
    ...survivors(),
  ]);
  const cut = new Map<string, Set<string>>();
  while (revealed.length > 0) {
    const left = Math.max(0, MAX_FILTER_STATES - built());
    const batch = used > room ? [] : revealed.slice(0, left);
    if (used <= room)
      for (const [key, c] of revealed.slice(left))
        cut.set(c.id, (cut.get(c.id) ?? new Set()).add(key));
    if (batch.length === 0) break;
    for (const [key] of batch) tried.add(key);
    const done = await build(batch);
    if (done.errors.length > 0) return { diagnostics: done.errors };
    const kept: typeof done.built = [];
    for (const b of done.built) {
      if (!fits(b[1], b[2])) continue;
      keep(...b);
      kept.push(b);
    }
    revealed = unique([
      ...kept.flatMap(([, c, state]) =>
        shownIn(
          c.header,
          c.state,
          state,
          ids.filter((other) => other !== c.id),
        ),
      ),
      ...survivors(),
    ]);
  }
  for (const param of live) {
    const count = cut.get(param.id)?.size ?? 0;
    if (count > 0)
      diagnostics.push(
        cutWarning(
          param,
          `dashboard "${dashboard}" leaves out ${count} picks of "${param.column}" in ${blocksOf(param)}, past the ${MAX_FILTER_STATES} a page builds`,
        ),
      );
  }
  const compare = compareOptions(page.data.locale);
  const crossfilter = live.flatMap((param): CrossfilterChoices[] => {
    const options = new Map<string, SelectOption>();
    for (const [key, pick] of Object.entries(picks)) {
      const [, id, option] = JSON.parse(key) as [string, string, string];
      const value = pick.select?.[id]?.[0];
      if (id === param.id && value !== undefined && !options.has(option)) {
        options.set(option, { key: option, value });
      }
    }
    return options.size === 0
      ? []
      : [
          {
            id: param.id,
            label: columnLabel(param.column),
            blocks: param.crossfilter ?? [],
            options: [...options.values()].sort(compare),
          },
        ];
  });
  diagnostics.push(...warnings);
  if (crossfilter.length === 0) return { ...unchanged, diagnostics };
  const data: SegmentData = {
    ...(segments ?? {
      version: SEGMENT_DATA_VERSION,
      states: Object.fromEntries(headers),
    }),
    crossfilter,
    picks: Object.fromEntries(
      Object.entries(picks).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
  return { data, diagnostics };
}

/**
 * A pick's state kept as the blocks that differ from its combination's state, by view: "" for the
 * data shown first, and each preset's key. The data shown first is left out when it equals the
 * preset it shows. Custom-range data is kept whole.
 */
function pickState(header: SegmentState, state: SegmentState): PickState {
  const changed = (own: DashboardData, base: DashboardData | undefined) =>
    own.blocks.filter((block) => {
      const before = base?.blocks.find((b) => b.id === block.id);
      return before === undefined || JSON.stringify(before) !== JSON.stringify(block);
    });
  const blocks: Record<string, BlockData[]> = {};
  for (const [key, view] of Object.entries(state.periods?.presets ?? {})) {
    blocks[key] = changed(view, header.periods?.presets[key]);
  }
  const shown = state.data.periodFilter?.selected;
  const preset = shown === undefined ? undefined : state.periods?.presets[shown];
  if (preset === undefined || JSON.stringify(preset.blocks) !== JSON.stringify(state.data.blocks)) {
    blocks[""] = changed(state.data, header.data);
  }
  return {
    selected: state.selected,
    ...(state.select ? { select: state.select } : {}),
    blocks,
    ...(state.periods?.custom
      ? { custom: customChanges(header.periods?.custom, state.periods.custom) }
      : {}),
  };
}

function customChanges(
  base: CustomRangeData | undefined,
  own: CustomRangeData,
): Partial<CustomRangeData> {
  if (base === undefined) return own;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const out: Partial<CustomRangeData> = { queries: own.queries };
  for (const key of Object.keys(own) as (keyof CustomRangeData)[]) {
    if (key !== "queries" && key !== "cubes" && !same(base[key], own[key])) {
      Object.assign(out, { [key]: own[key] });
    }
  }
  const cubes = Object.fromEntries(
    Object.entries(own.cubes).filter(([key, cube]) => !same(base.cubes[key], cube)),
  );
  return Object.keys(cubes).length > 0 ? { ...out, cubes } : out;
}

/** The filter values a combination binds, for running it again (its period presets). */
export function stateBindings(data: SegmentData, state: SegmentState): ParamBindings {
  return { ...(data.filter ? { [data.filter]: state.selected } : {}), ...(state.select ?? {}) };
}
