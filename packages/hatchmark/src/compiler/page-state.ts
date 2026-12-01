import type { BlockData, DashboardData } from "./dashboard-data.js";
import {
  type CustomRangeData,
  combinedState,
  customRangeDashboard,
  type PeriodData,
} from "./period-data.js";
import { parseDaysKey } from "./periods.js";
import { pickHasRows } from "./pick-rows.js";
import {
  crossKey,
  type PickState,
  type SegmentData,
  type SegmentState,
  segmentKey,
  stateKey,
} from "./segment-build.js";

/** What a built page embeds: its default data, and the period and filter states it reaches. */
export interface PageData {
  data: DashboardData;
  periods?: PeriodData;
  segments?: SegmentData;
}

/** A page state in page URL terms, with the data it shows. */
export interface PageState {
  data: DashboardData;
  /** The pick applied, by its filter id. */
  picks?: Record<string, string>;
  /** The id of a requested pick that the state leaves with no rows, so it was dropped. */
  cleared?: string;
}

export interface StateProblem {
  /** HM0002 for a filter or value the page doesn't offer; HM6008 for a state it didn't build. */
  code: "HM0002" | "HM6008";
  message: string;
  expected?: string[];
  input?: string;
}

type View = Pick<SegmentState, "data" | "periods">;

function pickedState(base: View, pick: PickState): View {
  const merge = (view: DashboardData, own: BlockData[] = []): DashboardData => ({
    ...view,
    blocks: view.blocks.map((block) => own.find((b) => b.id === block.id) ?? block),
  });
  const shown = base.data.periodFilter?.selected;
  const first = pick.blocks[""] ?? (shown === undefined ? undefined : pick.blocks[shown]);
  if (base.periods === undefined) return { data: merge(base.data, first) };
  const { custom: shared, ...periods } = base.periods;
  const own = pick.custom;
  const custom =
    own === undefined
      ? undefined
      : shared === undefined
        ? (own as CustomRangeData)
        : { ...shared, ...own, cubes: { ...shared.cubes, ...own.cubes } };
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

function withGrain(data: DashboardData, key: string): DashboardData {
  if (data.grainFilter === undefined) return data;
  return {
    ...data,
    grainFilter: { ...data.grainFilter, selected: key },
    blocks: data.blocks.map((block) => {
      if (block.type !== "line" && block.type !== "area" && block.type !== "bar") return block;
      const option = block.grains?.options.find((o) => o.key === key);
      if (block.grains === undefined || option === undefined) return block;
      const { totals: _, target: __, ...rest } = block;
      return {
        ...rest,
        axis: option.axis,
        series: option.series,
        ...(option.totals === undefined ? {} : { totals: option.totals }),
        ...(option.target === undefined ? {} : { target: option.target }),
        grains: { ...block.grains, selected: key },
      };
    }),
  };
}

const invalid = (id: string, value: string, expected: string[]): { problem: StateProblem } => ({
  problem: {
    code: "HM0002",
    message: `${id}=${value} is not a value the ${id} filter accepts`,
    expected,
    input: value,
  },
});

/**
 * Whether the page applies a pick of key on filter id in the state params name, rather than
 * clearing it. A state computed on request has no stored picks, so it applies none.
 */
export function pickApplies(
  page: PageData,
  params: URLSearchParams,
  bare: ReadonlySet<string>,
  id: string,
  key: string,
): boolean {
  const picked = new URLSearchParams(params);
  for (const column of page.segments?.crossfilter ?? []) picked.delete(column.id);
  picked.set(id, key);
  const period = page.data.periodFilter?.id;
  const state = resolvePageState(page, picked, bare, false);
  if ("problem" in state) return false;
  if (!("deferred" in state)) return state.cleared === undefined;
  if (period === undefined || !picked.has(period)) return false;
  picked.delete(period);
  const stored = resolvePageState(page, picked, bare, false);
  return !("problem" in stored) && !("deferred" in stored) && stored.cleared === undefined;
}

/**
 * The state a page shows for its URL's filter parameters, from what the page embeds: the same
 * lookups the page makes in the browser, with custom ranges and sets of several select values
 * computed by the same functions. Parameters a URL names without a value (?region) are in bare.
 * With compute false, a state that needs one of those computations answers { deferred: true }.
 */
export function resolvePageState(
  page: PageData,
  params: URLSearchParams,
  bare?: ReadonlySet<string>,
): PageState | { problem: StateProblem };
export function resolvePageState(
  page: PageData,
  params: URLSearchParams,
  bare: ReadonlySet<string>,
  compute: false,
): PageState | { problem: StateProblem } | { deferred: true };
export function resolvePageState(
  page: PageData,
  params: URLSearchParams,
  bare: ReadonlySet<string> = new Set(),
  compute = true,
): PageState | { problem: StateProblem } | { deferred: true } {
  const { data, periods, segments } = page;
  const periodId = data.periodFilter?.id;
  const grainId = data.grainFilter?.id;
  const segmentId = data.segmentFilter?.id;
  const selects = data.selectFilters ?? [];
  const columns = segments?.crossfilter ?? [];
  const known = [
    ...(periodId === undefined ? [] : [periodId]),
    ...(grainId === undefined ? [] : [grainId]),
    ...(segmentId === undefined ? [] : [segmentId]),
    ...selects.map((s) => s.id),
    ...columns.map((c) => c.id),
  ];
  for (const name of new Set(params.keys()))
    if (!known.includes(name))
      return {
        problem: {
          code: "HM0002",
          message: `dashboard "${data.name}" has no filter "${name}"`,
          expected: known,
          input: name,
        },
      };
  for (const name of known)
    if (name !== segmentId && !selects.some((s) => s.id === name) && params.getAll(name).length > 1)
      return {
        problem: {
          code: "HM0002",
          message: `${name} takes one value`,
          expected: [],
          input: params.getAll(name).join(","),
        },
      };

  const grain = grainId === undefined ? null : params.get(grainId);
  if (grain !== null && data.grainFilter?.options.every((o) => o.key !== grain))
    return invalid(grainId as string, grain, data.grainFilter?.options.map((o) => o.key) ?? []);

  const period = periodId === undefined ? null : params.get(periodId);
  if (period !== null && data.periodFilter !== undefined) {
    const presets = data.periodFilter.options.map((o) => o.key);
    const days = parseDaysKey(period);
    const span = data.periodFilter.custom;
    const fits =
      days !== undefined && span !== undefined && days.start >= span.start && days.end <= span.end;
    if (!presets.includes(period) && !fits) return invalid(periodId as string, period, presets);
  }

  const order = data.segmentFilter?.options.map((o) => o.name) ?? [];
  let on = data.segmentFilter?.selected ?? [];
  const requested = segmentId === undefined ? null : params.get(segmentId);
  if (requested !== null) {
    const names = requested === "" ? [] : requested.split(",");
    if (names.some((n) => !order.includes(n)) || new Set(names).size !== names.length)
      return invalid(segmentId as string, requested, order);
    on = names;
  }

  const chosen: string[][] = [];
  for (const select of selects) {
    const choices = segments?.selects?.find((s) => s.id === select.id);
    const keys = choices?.options.map((o) => o.key) ?? [];
    const wanted = params.getAll(select.id);
    if (wanted.length === 0) {
      chosen.push(select.selected);
      continue;
    }
    const all =
      bare.has(select.id) || (wanted.length === 1 && wanted[0] === "" && !keys.includes(""));
    if (all && choices?.listed) return invalid(select.id, "", keys);
    const picked = all ? [] : wanted;
    const unknown = picked.find((k) => !keys.includes(k));
    if (unknown !== undefined || new Set(picked).size !== picked.length)
      return invalid(select.id, unknown ?? picked.join(","), keys);
    if (!select.multiple && picked.length > 1) return invalid(select.id, picked.join(","), keys);
    const whole =
      select.multiple &&
      choices?.listed !== true &&
      choices?.blanks !== true &&
      picked.length === keys.length;
    chosen.push(whole ? [] : keys.filter((k) => picked.includes(k)));
  }

  const asked = columns.flatMap((c) => {
    const key = params.get(c.id);
    return key === null ? [] : [{ id: c.id, key }];
  });
  if (asked.length > 1)
    return {
      problem: {
        code: "HM0002",
        message: "a page applies one pick at a time",
        expected: asked.map((p) => p.id),
        input: asked.map((p) => `${p.id}=${p.key}`).join("&"),
      },
    };
  const pick = asked[0];
  if (pick !== undefined) {
    const keys = columns.find((c) => c.id === pick.id)?.options.map((o) => o.key) ?? [];
    if (!keys.includes(pick.key)) return invalid(pick.id, pick.key, keys);
  }

  const header = stateKey(chosen, segmentKey(on, order));
  let view: View | undefined;
  let applied = pick;
  let cleared: string | undefined;
  if (segments === undefined) view = { data, ...(periods ? { periods } : {}) };
  else {
    const base = segments.states[header];
    const picked = pick && segments.picks?.[crossKey(header, pick.id, pick.key)];
    if (pick !== undefined && picked === undefined) {
      applied = undefined;
      cleared = pick.id;
    }
    if (base !== undefined) view = picked ? pickedState(base, picked) : base;
    else if (segments.combine !== undefined && applied === undefined) {
      const combined = segments.combine.selects;
      const baseKey = JSON.stringify([
        ...selects.map((s, i) => (combined.includes(s.id) ? [] : (chosen[i] as string[]))),
        segmentKey(on, order),
      ]);
      if (!compute && segments.combine.bases[baseKey] !== undefined) return { deferred: true };
      const combinedChoices = selects.flatMap((s, i) =>
        combined.includes(s.id) ? [[s.id, chosen[i] as string[]] as const] : [],
      );
      const values = combinedChoices.map(([id, keys]) => [
        id,
        (segments.selects?.find((s) => s.id === id)?.options ?? [])
          .filter((o) => keys.includes(o.key))
          .map((o) => o.value),
      ]);
      view = combinedState(
        segments.combine,
        baseKey,
        Object.fromEntries(combinedChoices),
        Object.fromEntries(values),
      );
    }
  }
  if (view === undefined)
    return {
      problem: {
        code: "HM6008",
        message: `dashboard "${data.name}" has no built state for these filters, and this server runs no live queries`,
      },
    };

  const show = (v: View): DashboardData | undefined => {
    if (period === null) return v.data;
    const preset = v.periods?.presets[period];
    if (preset !== undefined) return preset;
    const days = parseDaysKey(period);
    return days && v.periods?.custom
      ? customRangeDashboard(v.periods.custom, v.periods.filter, days)
      : undefined;
  };
  const custom =
    period !== null &&
    view.periods?.presets[period] === undefined &&
    view.periods?.custom !== undefined &&
    parseDaysKey(period) !== undefined;
  if (!compute && custom) return { deferred: true };
  let shown = show(view);
  if (shown === undefined)
    return {
      problem: {
        code: "HM6008",
        message: `dashboard "${data.name}" has no data for ${periodId}=${period}`,
      },
    };
  if (applied !== undefined) {
    const blockPicks = shown.blocks.flatMap((b) => (b.pick ? [b.pick] : []));
    if (pickHasRows(blockPicks, applied) === false && segments !== undefined) {
      const base = segments.states[header];
      const plain = base && show(base);
      if (plain !== undefined) {
        shown = plain;
        cleared = applied.id;
        applied = undefined;
      }
    }
  }
  return {
    data: grain === null ? shown : withGrain(shown, grain),
    ...(applied ? { picks: { [applied.id]: applied.key } } : {}),
    ...(cleared ? { cleared } : {}),
  };
}
