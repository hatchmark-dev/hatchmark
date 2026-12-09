import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { type Diagnostic, docsCommand, isDiagnosticCode } from "../diagnostics/index.js";
import {
  blockId,
  checkReferences,
  type GeographyId,
  leafBlocks,
  type Metric,
  type Project,
  parseDiagnostics,
  type ReadEdge,
  type ResolvedGrain,
  readEdge,
  resolveGrain,
  timeNature,
} from "../spec/index.js";
import { assembleWith, type OtherRequest } from "./assemble.js";
import { missingAxisColumns } from "./columns.js";
import { expressionRefs } from "./expression.js";
import { canonicalJson } from "./hash.js";
import {
  type ContextHorizon,
  type PlannedHorizon,
  planTimeColumns,
  type TimeColumn,
} from "./horizons.js";
import {
  DAY_NS,
  describeInstant,
  firstAtWall,
  formatInstant,
  formatWall,
  fromLocal,
  lastWallBefore,
  parseInstant,
  toLocal,
} from "./instants.js";
import { matchDiagnostics } from "./map-report.js";
import { segmentValues, selectValues } from "./params.js";
import {
  type ExecutionContext,
  type MeasureComponent,
  type MeasureExpression,
  type ParamBindings,
  type PlannedQuery,
  type QueryExecutor,
  type QueryPlan,
  type QueryResult,
  readsNoData,
  readsRawSql,
} from "./plan.js";
import { planDashboard, queryId, ROWS_MEASURE } from "./planner.js";
import { withReadDays } from "./reads.js";
import {
  asOfCutoff,
  boundInstant,
  bucketEnd,
  bucketStart,
  type Cutoff,
  earlier,
  later,
  measureHorizon,
  nextDay,
  previousDay,
  queryBounds,
  resolveRange,
  SUPPORTED_DATES,
  windowAt,
} from "./windows.js";

/**
 * A QueryExecutor that can also measure source horizons (RFC 0001 section 6.1). horizon returns the
 * latest value of a column over all rows, ignoring filters: "YYYY-MM-DD" for a DATE column, else the
 * UTC instant "YYYY-MM-DDTHH:MM:SS.ffffff", nine fraction digits for a TIMESTAMP_NS column
 * (timestamps without an offset read in the source's
 * timezone, else UTC); latest is undefined when the column is empty, and naive is true for a
 * timestamp column without an offset.
 */
export interface DashboardExecutor extends QueryExecutor {
  horizon(column: TimeColumn): Promise<{ latest?: string; date: boolean; naive: boolean }>;
}

/**
 * The executor, keeping each result it returns and returning it again when the same query runs in
 * a context that differs only in the bindings of filters the query does not have. Queries that run
 * raw SQL always run. Only for executions over one snapshot of the sources, such as one page build.
 */
export function reusingResults(executor: DashboardExecutor): DashboardExecutor {
  const kept = new Map<string, Promise<QueryResult>>();
  const keyOf = (query: PlannedQuery, context: ExecutionContext) => {
    const ids = new Set(query.params.map((p) => p.id));
    const bindings = Object.fromEntries(
      Object.entries(context.bindings).filter(([id]) => ids.has(id)),
    );
    return canonicalJson([query.id, { ...context, bindings }]);
  };
  const keep = (key: string, result: Promise<QueryResult>) => {
    kept.set(key, result);
    result.catch(() => kept.delete(key));
    return result;
  };
  const many = executor.executeMany?.bind(executor);
  return {
    horizon: (column) => executor.horizon(column),
    execute(query, context) {
      if (readsRawSql(query)) return executor.execute(query, context);
      const key = keyOf(query, context);
      return kept.get(key) ?? keep(key, executor.execute(query, context));
    },
    ...(many === undefined
      ? {}
      : {
          executeMany(query, contexts) {
            if (readsRawSql(query)) return many(query, contexts);
            const keys = contexts.map((context) => keyOf(query, context));
            const missing = [...new Set(keys.filter((key) => !kept.has(key)))];
            if (missing.length > 0) {
              const ran = many(
                query,
                missing.map((key) => contexts[keys.indexOf(key)] as ExecutionContext),
              );
              for (const [i, key] of missing.entries()) {
                keep(
                  key,
                  ran.then((results) => results[i] as QueryResult),
                );
              }
            }
            return Promise.all(keys.map((key) => kept.get(key) as Promise<QueryResult>));
          },
        }),
  };
}

function failure(message: string): Diagnostic {
  return {
    code: "HM2015",
    severity: "error",
    message,
    ...(/Overflow in (SUM of DECIMAL|HUGEINT addition)/.test(message)
      ? {
          help: "exact decimals are summed in at most 38 digits; cast the column to a float in the source's query, such as amount::double precision, when the total needs more",
        }
      : {}),
    docs: docsCommand("HM2015"),
  };
}

const DATA_CODES = new Set([
  "HM2010",
  "HM2015",
  "HM2016",
  "HM2074",
  "HM2040",
  "HM2041",
  "HM2042",
  "HM2043",
  "HM2044",
  "HM2045",
  "HM2046",
  "HM2047",
  "HM2048",
  "HM2049",
  "HM2051",
  "HM2053",
  "HM2054",
  "HM2055",
  "HM2056",
  "HM2059",
]);

/**
 * The diagnostic of a failed data read: the executor's own code and help when it gives one (a
 * source that cannot be read), else HM2015 with the context prefixed.
 */
export function dataFailure(context: string, error: unknown): Diagnostic {
  const { code, help } = (error ?? {}) as { code?: unknown; help?: unknown };
  const text = error instanceof Error ? error.message : String(error);
  if (typeof code === "string" && DATA_CODES.has(code) && isDiagnosticCode(code)) {
    return {
      code,
      severity: "error",
      message: text,
      ...(typeof help === "string" ? { help } : {}),
      docs: docsCommand(code),
    };
  }
  return failure(`${context}${text}`);
}

const sharedChecks = new WeakMap<Project, Diagnostic[] | undefined>();

/**
 * A copy of the project whose errors blockingErrors works out once for every run that reads it,
 * such as a build's runs of each page. The project must not change while the copy is in use.
 */
export function checkedOnce(project: Project): Project {
  const shared = { ...project };
  sharedChecks.set(shared, undefined);
  return shared;
}

function projectErrors(project: Project): Diagnostic[] {
  const shared = sharedChecks.has(project);
  const known = sharedChecks.get(project);
  if (known !== undefined) return known;
  const errors = [...parseDiagnostics(project), ...checkReferences(project)].filter(
    (d) => d.severity === "error",
  );
  if (shared) sharedChecks.set(project, errors);
  return errors;
}

/** Errors in the project that keep this dashboard from running: all but other dashboards'. */
export function blockingErrors(project: Project, dashboard: string): Diagnostic[] {
  const others = new Set(
    [...project.dashboards.values()].filter((d) => d.name !== dashboard).map((d) => d.file),
  );
  return projectErrors(project).filter((d) => !(d.file !== undefined && others.has(d.file)));
}

const startOf = (date: string, timezone: string) => firstAtWall(parseInstant(date), timezone);

/**
 * The ExecutionContext of a plan with nothing bound, and the data diagnostics of its horizons
 * (RFC 0001 sections 6.1 and 6.3). Each time column the plan reads is measured once. A horizon is
 * the exclusive instant a source is complete through: just after its latest timestamp, or the end of
 * its latest date, moved back by the freshness lag. The as-of instant T is the newest voting horizon
 * for "latest_data", the oldest for "latest_common_data", and the end of the date for a fixed asOf;
 * the as-of date is the last local date before T. Every window is then checked against the supported
 * dates.
 *
 * A plan that reads no data (readsNoData) measures nothing, unless readsData says a page it stands
 * for does: its context is undated and ends at the last supported date, which assembly leaves out
 * of the page.
 *
 * Errors: HM4011 when "latest_data" has no voting horizon to resolve from; HM2015 when a horizon
 * cannot be measured or a date is out of range. Warnings: HM4010 for a source more than a day
 * behind T, HM4012 for a column whose newest value is more than a day after the build machine's clock
 * (now; it never stops the build or changes the output), and HM4013 for a block whose every window
 * starts at or after its horizon. Notes: HM4016 for timestamps without an offset that a source with
 * no timezone has, in a project whose time zone isn't UTC, and HM4024 for a block whose window is
 * empty because no day of it is complete yet (its data has begun after the window's start).
 */
export async function executionContext(
  project: Project,
  plan: QueryPlan,
  executor: DashboardExecutor,
  now?: Date,
  voting?: ReadonlySet<string>,
  readsData = false,
): Promise<{ context?: ExecutionContext; diagnostics: Diagnostic[] }> {
  if (readsNoData(plan) && !readsData) {
    const end = formatInstant(startOf(nextDay(SUPPORTED_DATES.last), plan.timezone));
    return {
      context: {
        asOf: SUPPORTED_DATES.last,
        timezone: plan.timezone,
        anchors: plan.anchors,
        bindings: {},
        asOfInstant: end,
        horizons: [],
        pageThrough: end,
        undated: true,
      },
      diagnostics: [],
    };
  }
  const votes = (h: PlannedHorizon) =>
    h.votes && (voting === undefined || voting.has(horizonKey(h)));
  const config = project.config;
  const tz = plan.timezone;
  const atSource = (source: string) => {
    const pointer = `/sources/${source}`;
    return { file: config.file, pointer, ...config.document.locationOf(pointer) };
  };
  const notes: Diagnostic[] = [];
  const latest = new Map<string, Awaited<ReturnType<DashboardExecutor["horizon"]>>>();
  const measure = async (column: TimeColumn) => {
    const key = JSON.stringify([column.source, column.column]);
    let result = latest.get(key);
    if (result === undefined) {
      result = await executor.horizon(column);
      latest.set(key, result);
    }
    return result;
  };
  const measured = new Map<PlannedHorizon, bigint | undefined>();
  const civil = new Map<PlannedHorizon, string>();
  const newest = new Map<PlannedHorizon, bigint>();
  const naive = new Set<string>();
  try {
    for (const column of planTimeColumns(plan)) {
      const declared = config.spec?.sources[column.source];
      const zoned = declared !== undefined && declared.type !== "lookup" && declared.timezone;
      if ((await measure(column)).naive && !zoned && tz !== "UTC") naive.add(column.source);
    }
    for (const h of plan.horizons) {
      if (typeof h.rule === "object" && "through" in h.rule) {
        if (h.rule.through !== "as_of") {
          measured.set(h, startOf(nextDay(h.rule.through), tz));
          civil.set(h, nextDay(h.rule.through));
        }
        continue;
      }
      if (h.column === undefined) continue;
      const result = await measure({ source: h.source, column: h.column });
      if (result.latest === undefined) {
        measured.set(h, undefined);
        continue;
      }
      newest.set(h, result.date ? startOf(result.latest, tz) : parseInstant(result.latest));
      const lag = typeof h.rule === "object" ? h.rule.lag : undefined;
      const days = lag !== undefined && "days" in lag ? BigInt(lag.days) * DAY_NS : 0n;
      let through = result.date
        ? firstAtWall(parseInstant(nextDay(result.latest)) - days, tz)
        : parseInstant(result.latest) + (/\.\d{7,}$/.test(result.latest) ? 1n : 1000n);
      if (!result.date && days > 0n) through = fromLocal(toLocal(through, tz) - days, tz);
      const hours = lag !== undefined && "hours" in lag;
      if (hours) through -= BigInt(lag.hours) * 3_600_000_000_000n;
      measured.set(h, through);
      if (result.date && !hours) {
        civil.set(
          h,
          formatWall(parseInstant(nextDay(result.latest)) - days).split("T")[0] as string,
        );
      }
    }
  } catch (error) {
    return { diagnostics: [dataFailure("cannot measure source horizons: ", error)] };
  }
  for (const source of naive) {
    notes.push({
      code: "HM4016",
      severity: "note",
      message: `source "${source}" has timestamps without an offset, read as UTC, in a project whose time zone is ${tz}`,
      ...atSource(source),
      help: `set "timezone" on the source when its timestamps are local times, such as "${tz}"`,
      docs: docsCommand("HM4016"),
    });
  }

  const readDate = (cut: Cutoff): string =>
    cut.date !== undefined
      ? previousDay(cut.date)
      : (formatWall(lastWallBefore(cut.at, tz)).split("T")[0] as string);
  const newer = (a: Cutoff, b: Cutoff, common: boolean): Cutoff => {
    const [da, db] = [parseInstant(readDate(a)), parseInstant(readDate(b))];
    if (da !== db) return da < db === common ? a : b;
    if ((a.date === undefined) !== (b.date === undefined))
      return (a.date === undefined) === common ? a : b;
    return common ? earlier(a, b, tz) : later(a, b, tz);
  };
  let instant: bigint;
  let asOfDate: string | undefined;
  let fixedAsOf: string | undefined;
  const asOfRule = plan.period.asOf;
  if (asOfRule === "latest_data" || asOfRule === "latest_common_data") {
    const picked = plan.horizons
      .filter(votes)
      .flatMap((h) => {
        const at = measured.get(h);
        const date = civil.get(h);
        return at === undefined ? [] : [{ at, ...(date !== undefined ? { date } : {}) }];
      })
      .reduce<Cutoff | undefined>(
        (a, b) => (a === undefined ? b : newer(a, b, asOfRule === "latest_common_data")),
        undefined,
      );
    if (picked === undefined) {
      const empty = plan.horizons.filter((h) => votes(h) && h.column !== undefined);
      return {
        diagnostics: [
          {
            code: "HM4011",
            severity: "error",
            message:
              empty.length > 0
                ? `${asOfRule} found no dates in ${empty.map((h) => `${h.source}.${h.column}`).join(", ")}`
                : `${asOfRule} needs a source to resolve from, but no metric on this dashboard has a time column that votes`,
            ...(empty.length > 0 && empty[0] ? atSource(empty[0].source) : {}),
            help: 'set period.asOf to a date, or give a source a "freshness" rule',
            docs: docsCommand("HM4011"),
          },
        ],
      };
    }
    instant = picked.at;
    asOfDate = picked.date;
  } else {
    if (!(asOfRule >= SUPPORTED_DATES.first && asOfRule <= SUPPORTED_DATES.last)) {
      return {
        diagnostics: [
          failure(
            `the as-of date ${asOfRule} is outside the supported dates ${SUPPORTED_DATES.first} to ${SUPPORTED_DATES.last}`,
          ),
        ],
      };
    }
    instant = startOf(nextDay(asOfRule), tz);
    asOfDate = nextDay(asOfRule);
    fixedAsOf = asOfRule;
  }
  const lastDay = lastWallBefore(instant, tz);
  if (
    lastDay < parseInstant(SUPPORTED_DATES.first) ||
    lastDay >= parseInstant(nextDay(SUPPORTED_DATES.last))
  ) {
    return {
      diagnostics: [
        failure(
          `the as-of instant ${formatInstant(instant)} is outside the supported dates ${SUPPORTED_DATES.first} to ${SUPPORTED_DATES.last}`,
        ),
      ],
    };
  }
  const asOf =
    fixedAsOf ??
    (asOfDate !== undefined ? previousDay(asOfDate) : formatWall(lastDay).slice(0, 10));

  const asOfCut: Cutoff = { at: instant, ...(asOfDate !== undefined ? { date: asOfDate } : {}) };
  const cutoffOf = (h: PlannedHorizon): Cutoff | undefined => {
    const at = measured.get(h);
    if (at === undefined) return h.votes ? undefined : asOfCut;
    const date = civil.get(h);
    return { at, ...(date !== undefined ? { date } : {}) };
  };
  const horizons = plan.horizons.flatMap((h): ContextHorizon[] => {
    const cut = cutoffOf(h);
    if (cut === undefined) return [];
    return [
      {
        source: h.source,
        ...(h.column !== undefined ? { column: h.column } : {}),
        through: formatInstant(cut.at),
        ...(cut.date !== undefined ? { date: cut.date } : {}),
      },
    ];
  });
  const newestVote = plan.horizons
    .filter((h) => votes(h) && measured.get(h) !== undefined)
    .map(cutoffOf)
    .reduce<Cutoff | undefined>(
      (a, b) => (b === undefined ? a : a === undefined ? b : newer(a, b, false)),
      undefined,
    );
  const page = newestVote === undefined ? asOfCut : earlier(newestVote, asOfCut, tz);
  const context: ExecutionContext = {
    asOf,
    timezone: tz,
    anchors: plan.anchors,
    bindings: {},
    asOfInstant: formatInstant(instant),
    ...(asOfDate !== undefined ? { asOfDate } : {}),
    horizons,
    pageThrough: formatInstant(page.at),
    ...(page.date !== undefined ? { pageDate: page.date } : {}),
  };
  try {
    const day = parseInstant(asOf);
    if (day < parseInstant(SUPPORTED_DATES.first) || day > parseInstant(SUPPORTED_DATES.last)) {
      throw new RangeError(
        `the as-of date ${asOf} is outside the supported dates ${SUPPORTED_DATES.first} to ${SUPPORTED_DATES.last}`,
      );
    }
    for (const query of plan.queries) queryBounds(query, context);
    for (const shift of ["none", plan.period.compare] as const) {
      resolveRange(plan.period.range, shift, asOf, plan.anchors);
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { diagnostics: [failure(error.message)] };
  }

  const behind = new Set<string>();
  for (const [h, through] of measured) {
    if (through === undefined || behind.has(h.source) || through >= instant - DAY_NS) continue;
    behind.add(h.source);
    notes.push({
      code: "HM4010",
      severity: "warning",
      message: `source "${h.source}" is complete through ${describeInstant(through, tz)}, more than a day before the as-of ${describeInstant(instant, tz)}`,
      ...atSource(h.source),
      help: 'check that the data is current, or set "freshness" on the source to say how complete it is',
      docs: docsCommand("HM4010"),
    });
  }
  if (now !== undefined) {
    const limit = BigInt(now.getTime()) * 1_000_000n + DAY_NS;
    const ahead = new Set<string>();
    for (const [h, latest] of newest) {
      if (h.column === undefined || ahead.has(h.source) || latest <= limit) continue;
      ahead.add(h.source);
      notes.push({
        code: "HM4012",
        severity: "warning",
        message: `source "${h.source}" has data in "${h.column}" through ${describeInstant(latest, tz)}, more than a day after this machine's clock (${describeInstant(limit - DAY_NS, tz)})`,
        ...atSource(h.source),
        help: "look for future-dated rows, such as a typo in a year or scheduled entries, or set period.asOf",
        docs: docsCommand("HM4012"),
      });
    }
  }

  const file = project.dashboards.get(plan.dashboard);
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  for (const block of plan.blocks) {
    const current = block.queryIds
      .map((id) => queries.get(id))
      .filter((q) => q !== undefined && q.window.shift === "none");
    const empty =
      current.length > 0 &&
      current.every((query) => {
        const bounds = query && queryBounds(query, context);
        return (
          bounds?.kind === "bounded" &&
          boundInstant(bounds.start, tz) >= boundInstant(bounds.end, tz)
        );
      });
    if (!empty) continue;
    const location = file
      ? { file: file.file, pointer: block.pointer, ...file.document.locationOf(block.pointer) }
      : {};
    const first = current[0] && queryBounds(current[0], context);
    const start =
      first?.kind === "bounded" && !first.start.endsWith("Z")
        ? boundInstant(first.start, tz)
        : undefined;
    const horizon = current
      .map((query) => query && measureHorizon(query, context))
      .reduce<bigint | undefined>(
        (a, h) => (h === undefined || (a !== undefined && a <= h) ? a : h),
        undefined,
      );
    if (start !== undefined && horizon !== undefined && horizon > start) {
      notes.push({
        code: "HM4024",
        severity: "note",
        message: `block "${block.blockId}" has no complete day yet: its window starts ${describeInstant(start, tz)} and the data it reads runs through ${describeInstant(horizon, tz)}, so it shows no value`,
        ...location,
        help: "the block fills in once a day of its window is complete; set period.asOf to show an earlier, complete day",
        docs: docsCommand("HM4024"),
      });
      continue;
    }
    notes.push({
      code: "HM4013",
      severity: "warning",
      message: `block "${block.blockId}" has no data in its window: the data it reads ends before the window starts`,
      ...location,
      help: "pick a range that ends after the data does, or set period.asOf",
      docs: docsCommand("HM4013"),
    });
  }
  const specs = new Map<string, Metric>();
  for (const [name, metricFile] of project.metrics) {
    if (metricFile.spec) specs.set(name, metricFile.spec);
  }
  const ids = (e: MeasureExpression): string[] => expressionRefs(e).map((ref) => ref.queryId);
  const local = (text: string) =>
    text.endsWith("Z") ? toLocal(parseInstant(text), tz) : parseInstant(text);
  for (const block of plan.blocks) {
    const spec = leafBlocks(file?.spec?.blocks ?? []).find(
      (p) => blockId(p.block, p.index) === block.blockId,
    )?.block;
    if (spec === undefined || !("incomplete" in spec) || spec.incomplete !== "show") continue;
    const grain = block.grain ?? (spec.grain && resolveGrain(spec.grain, plan.anchors));
    const readings = block.grains ?? (grain ? [{ grain, measures: block.measures }] : []);
    const partial = readings.flatMap(({ grain, measures }) =>
      Object.entries(measures)
        .filter(
          ([name, expression]) =>
            timeNature(name, specs) === "flow" &&
            ids(expression).some((id) => {
              const query = queries.get(id);
              const horizon = query && measureHorizon(query, context);
              const bounds = query && windowAt(query, context, asOfCutoff(context));
              if (horizon === undefined || bounds === undefined) return false;
              const at = toLocal(horizon, tz);
              const start = bounds.kind === "bounded" ? local(bounds.start) : undefined;
              if (start !== undefined && at <= start) return false;
              const end = bounds.end === undefined ? at : local(bounds.end);
              const last = formatWall(end < at ? end - 1n : lastWallBefore(horizon, tz)).slice(
                0,
                10,
              );
              const bucket = bucketStart(last, grain);
              return (
                (start !== undefined && start > parseInstant(bucket)) ||
                at < parseInstant(bucketEnd(bucket, grain))
              );
            }),
        )
        .map(([name]) => ({ name, unit: grain.unit })),
    );
    const [first] = partial;
    if (first === undefined) continue;
    const pointer = `${block.pointer}/incomplete`;
    notes.push({
      code: "HM4014",
      severity: "warning",
      message: `block "${block.blockId}" shows its last ${first.unit} as complete, but the data for "${first.name}" covers only part of it, so it reads low`,
      ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
      help: 'use "mark" (the default) to show it as in progress, or "hide" to leave it out',
      docs: docsCommand("HM4014"),
    });
  }
  return { context, diagnostics: notes };
}

/**
 * Plans a dashboard, runs its queries and assembles DashboardData, with the filter defaults bound.
 * The project is checked first: any error in hatchmark.yaml, a metric, or this dashboard is
 * returned without running anything. The as-of date resolves once, before any query runs, from the
 * source horizons (executionContext), so every window ends on the same day. now is the build
 * machine's clock, used only for the HM4012 warning. bindings sets filter values (a period filter's
 * preset or custom range); unbound filters read their defaults. Queries run
 * one after another in plan order, except comparisons that have no window (a period filter set to
 * all_time), which are skipped so their KPIs show no comparison. A failing query or an empty
 * latest_data is an HM2015 error.
 */
export async function runDashboard(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  now?: Date,
  bindings: ParamBindings = {},
  options: RunOptions = {},
): Promise<{ data?: DashboardData; diagnostics: Diagnostic[] }> {
  const [run] = await runDashboardBindings(project, dashboard, executor, [bindings], now, options);
  return run ?? { diagnostics: [] };
}

/**
 * runDashboard for several sets of bindings, such as a period filter's presets: one result per
 * set, in order, each equal to runDashboard's for that set. The checks, the plan and the as-of date
 * are worked out once; each query runs once for every set through the executor's executeMany when
 * it has one, and sets that give a query the same window and select values share its run.
 */
export interface RunOptions {
  /**
   * The horizons that decide a latest_data or latest_common_data as-of, such as another plan's
   * voting horizons. They are measured even when no block of this plan reads them; the plan's own
   * horizons are measured as usual and don't vote. Every voting horizon of the plan votes when absent.
   */
  voting?: readonly PlannedHorizon[];
  /** The geographies each select filter matches region aliases with, by filter id (PlanOptions). */
  geographies?: Readonly<Record<string, readonly GeographyId[]>>;
  /** Whether text cards are checked against the cards in their row (HM5051). Defaults to true. */
  textFit?: boolean;
  /**
   * Whether the page this plan stands for reads data, such as the dashboard a query's block comes
   * from: a plan that reads no data of its own then resolves the page's as-of instead of having
   * none. Defaults to false.
   */
  readsData?: boolean;
  /**
   * The ids of the only blocks to run and assemble, such as a page's map blocks for their checks.
   * The as-of date and its checks still cover every block of the page. Defaults to every block.
   */
  blocks?: ReadonlySet<string>;
}

function onlyBlocks(plan: QueryPlan, ids: ReadonlySet<string>): QueryPlan {
  const blocks = plan.blocks.filter((b) => ids.has(b.blockId));
  const read = new Set(blocks.flatMap((b) => b.queryIds));
  return { ...plan, blocks, queries: plan.queries.filter((q) => read.has(q.id)) };
}

const horizonKey = (h: { source: string; column?: string | undefined }) =>
  JSON.stringify([h.source, h.column ?? ""]);

function withHorizons(plan: QueryPlan, extra: readonly PlannedHorizon[]): QueryPlan {
  const byKey = new Map(plan.horizons.map((h) => [horizonKey(h), h]));
  for (const h of extra) if (!byKey.has(horizonKey(h))) byKey.set(horizonKey(h), h);
  return {
    ...plan,
    horizons: [...byKey.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, h]) => h),
  };
}

export async function runDashboardBindings(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  bindingsList: ParamBindings[],
  now?: Date,
  options: RunOptions = {},
): Promise<{ data?: DashboardData; diagnostics: Diagnostic[] }[]> {
  const errors = blockingErrors(project, dashboard);
  if (errors.length > 0) return bindingsList.map(() => ({ diagnostics: errors }));
  const planned = planDashboard(
    project,
    dashboard,
    options.geographies === undefined ? {} : { geographies: options.geographies },
  );
  const { diagnostics } = planned;
  if (planned.plan === undefined) return bindingsList.map(() => ({ diagnostics }));
  const missing = missingAxisColumns(project, dashboard, planned.plan);
  if (missing.length > 0)
    return bindingsList.map(() => ({ diagnostics: [...diagnostics, ...missing] }));
  const plan = withHorizons(planned.plan, options.voting ?? []);

  const resolved = await executionContext(
    project,
    plan,
    executor,
    now,
    options.voting === undefined ? undefined : new Set(options.voting.map(horizonKey)),
    options.readsData,
  );
  diagnostics.push(...resolved.diagnostics);
  const base = resolved.context;
  if (base === undefined) return bindingsList.map(() => ({ diagnostics }));
  const ran = options.blocks === undefined ? plan : onlyBlocks(plan, options.blocks);
  const contexts: ExecutionContext[] = bindingsList.map((bindings) => ({ ...base, bindings }));
  const outcomes: (QueryOutcome | undefined)[][] = [];
  const failed = new Set<number>();
  for (const query of ran.queries) {
    const live = contexts.map((context, at) => (failed.has(at) ? undefined : context));
    const outcome = await runQuery(executor, query, live);
    outcome.forEach((o, at) => {
      if (o !== undefined && "error" in o) failed.add(at);
    });
    outcomes.push(outcome);
  }
  const empties: (Record<string, number | null> | undefined)[] = [];
  for (const query of ran.queries) empties.push(await emptyValues(executor, query, base));
  const snapshots = await snapshotDays(ran, executor, base);
  const markers = await snapshotMarkers(ran, executor, base);
  const edges = readEdges(project);
  const out: { data?: DashboardData; diagnostics: Diagnostic[] }[] = [];
  for (const [at, context] of contexts.entries()) {
    const results = new Map<string, QueryResult>();
    const imprecise = new Map<string, Diagnostic>();
    let failed: { diagnostics: Diagnostic[] } | undefined;
    for (const [q, query] of ran.queries.entries()) {
      const outcome = outcomes[q]?.[at];
      if (outcome === undefined) continue;
      if ("error" in outcome) {
        failed = {
          diagnostics: [
            ...diagnostics,
            dataFailure(`query on source "${query.source}" failed: `, outcome.error),
          ],
        };
        break;
      }
      const { result } = outcome;
      const zero = empties[q];
      results.set(query.id, zero === undefined ? result : { ...result, empty: zero });
      for (const { column, maxAbs } of result.imprecise ?? []) {
        imprecise.set(JSON.stringify([query.source, column]), {
          code: "HM4004",
          severity: "warning",
          message: `column "${column}" of source "${query.source}" holds values up to ${maxAbs.toExponential(2)}; sums of floating-point values are accurate only within ±1e15`,
          help: "store the values in a smaller unit or as DECIMAL (Parquet), or split very large and very small values into separate columns",
          docs: docsCommand("HM4004"),
        });
      }
    }
    if (failed !== undefined) {
      out.push(failed);
      continue;
    }
    const textFit = options.textFit ?? true;
    let assembled = assemble(project, ran, results, context, textFit);
    for (let pass = 0; pass < 3 && assembled.others !== undefined; pass++) {
      await foldExactly(executor, ran, results, assembled.others, context);
      assembled = assemble(project, ran, results, context, textFit);
    }
    const data =
      assembled.data &&
      withReadDays(
        assembled.data,
        ran,
        context,
        edges,
        (query) => queryBounds(query, context),
        (query) =>
          query.evaluation === undefined
            ? undefined
            : markers.get(snapshotKey(query.source, query.evaluation.column)),
      );
    out.push({
      ...(data ? { data } : {}),
      diagnostics: [
        ...diagnostics,
        ...(data && at === 0 ? matchDiagnostics(project, data) : []),
        ...(data && at === 0 ? snapshotGaps(project, ran, data, context, snapshots) : []),
        ...imprecise.values(),
        ...largeResults(project, dashboard, ran, results),
        ...assembled.diagnostics,
      ],
    });
  }
  return out;
}

/**
 * Runs each requested Other row's queries over the rows of its folded keys alone and stores the
 * values in the query's result, for SQL metrics whose groups do not add up to their union. A query
 * that fails stores nothing, so assembly shows no value for that Other row (HM4063).
 */
async function foldExactly(
  executor: QueryExecutor,
  plan: QueryPlan,
  results: Map<string, QueryResult>,
  requests: readonly OtherRequest[],
  context: ExecutionContext,
): Promise<void> {
  for (const { queryId: id, set: index, rows, among, window } of requests) {
    const query = plan.queries.find((q) => q.id === id);
    const result = results.get(id);
    if (query === undefined || result === undefined) continue;
    const set = query.groupingSets[index] ?? [];
    const { id: _, orderBy: __, limit: ___, ...rest } = query;
    const shape = {
      ...rest,
      dimensions: [],
      groupingSets: [[]],
      among: {
        dimensions: set.flatMap((i) => (query.dimensions[i] ? [query.dimensions[i]] : [])),
        rows: among.map((row) => set.map((i) => row[i] ?? null)),
      },
      ...(window === undefined
        ? {}
        : {
            window: { ...query.window, range: window },
            params: query.params.filter(
              (p) => !(p.kind === "period" && p.column === query.window.column),
            ),
          }),
    };
    let row: unknown[];
    let columns: string[];
    try {
      const exact = await executor.execute({ id: queryId(shape), ...shape }, context);
      row = exact.rows[0] ?? [];
      columns = exact.columns.map((c) => c.name);
    } catch {
      continue;
    }
    const values = Object.fromEntries(
      query.measures
        .flatMap((m) => m.components)
        .map((c) => {
          const value = row[columns.indexOf(c.id)];
          return [c.id, typeof value === "number" ? value : null];
        }),
    );
    results.set(id, {
      ...result,
      others: [
        ...(result.others ?? []),
        { set: index, rows: [...rows], values, ...(window === undefined ? {} : { window }) },
      ],
    });
  }
}

type QueryOutcome = { result: QueryResult } | { error: unknown };

const snapshotKey = (source: string, column: string) => JSON.stringify([source, column]);

/**
 * The local dates holding a snapshot of each source and time column a snapshot query buckets in
 * time, over all rows through the horizon and ignoring filters (RFC 0001 section 6.7, HM4015).
 * A column whose query fails is left out; the block's own query reports the failure.
 */
async function snapshotDays(
  plan: QueryPlan,
  executor: DashboardExecutor,
  context: ExecutionContext,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const query of plan.queries) {
    const column = query.evaluation?.column;
    if (column === undefined || !query.dimensions.some((d) => d.kind === "time")) continue;
    const key = snapshotKey(query.source, column);
    if (out.has(key)) continue;
    const shape: Omit<PlannedQuery, "id"> = {
      source: query.source,
      input: query.input,
      measures: [ROWS_MEASURE],
      dimensions: [{ kind: "time", column, grain: { unit: "day" } }],
      groupingSets: [[0]],
      window: {
        range: "all_time",
        shift: "none",
        column,
        horizons: [{ source: query.source, column }],
      },
      params: [],
      evaluation: { kind: "snapshot", column, pick: "last" },
    };
    try {
      const result = await executor.execute({ id: queryId(shape), ...shape }, context);
      out.set(
        key,
        result.rows.flatMap((row) => (typeof row[0] === "string" ? [row[0]] : [])).sort(),
      );
    } catch {}
  }
  return out;
}

/**
 * Every snapshot of each source and time column a query reads at one snapshot (over_time last or
 * first), as the snapshot dimension gives it ("YYYY-MM-DD" or a UTC "...Z" instant), over all rows
 * through the horizon and ignoring filters, so a KPI can tell which one its window picked. A
 * column whose query fails is left out.
 */
async function snapshotMarkers(
  plan: QueryPlan,
  executor: DashboardExecutor,
  context: ExecutionContext,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const query of plan.queries) {
    const evaluation = query.evaluation;
    if (evaluation === undefined || (evaluation.pick !== "last" && evaluation.pick !== "first")) {
      continue;
    }
    const { column } = evaluation;
    const key = snapshotKey(query.source, column);
    if (out.has(key)) continue;
    const shape: Omit<PlannedQuery, "id"> = {
      source: query.source,
      input: query.input,
      measures: [ROWS_MEASURE],
      dimensions: [
        { kind: "time", column, grain: { unit: "day" } },
        { kind: "snapshot", column },
      ],
      groupingSets: [[0, 1]],
      window: {
        range: "all_time",
        shift: "none",
        column,
        horizons: [{ source: query.source, column }],
      },
      params: [],
      evaluation: { kind: "snapshot", column, pick: "last" },
    };
    try {
      const result = await executor.execute({ id: queryId(shape), ...shape }, context);
      out.set(
        key,
        result.rows.flatMap((row) => (typeof row[1] === "string" ? [row[1]] : [])),
      );
    } catch {}
  }
  return out;
}

/**
 * HM4015 for each time series that reads a snapshot query: complete buckets after the source's
 * first snapshot that hold none (shown as gaps), and complete buckets whose latest snapshot is
 * before their last day (shown as of that snapshot). A bucket is complete when it ends at or before
 * the source's horizon and the as-of; a clipped first bucket is not.
 */
function snapshotGaps(
  project: Project,
  plan: QueryPlan,
  data: DashboardData,
  context: ExecutionContext,
  snapshots: ReadonlyMap<string, string[]>,
): Diagnostic[] {
  const file = project.dashboards.get(plan.dashboard);
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const tz = context.timezone;
  const asOf = parseInstant(context.asOfInstant ?? "");
  const ids = (e: MeasureExpression): string[] => expressionRefs(e).map((ref) => ref.queryId);
  const out: Diagnostic[] = [];
  for (const block of data.blocks) {
    if (block.type !== "line" && block.type !== "area" && block.type !== "bar") continue;
    if (block.axis.kind !== "time") continue;
    const { buckets } = block.axis;
    const planned = plan.blocks.find((b) => b.blockId === block.id);
    if (planned === undefined) continue;
    const clipped = block.series.some((s) => s.partial?.some((p) => p.edge === "start"));
    const read = new Map<string, { source: string; column: string; grain: ResolvedGrain }>();
    for (const expression of Object.values(planned.measures)) {
      for (const id of ids(expression)) {
        const query = queries.get(id);
        const column = query?.evaluation?.column;
        const time = query?.dimensions.find((d) => d.kind === "time");
        if (query === undefined || column === undefined || time?.kind !== "time") continue;
        read.set(snapshotKey(query.source, column), {
          source: query.source,
          column,
          grain: time.grain,
        });
      }
    }
    for (const [key, { source, column, grain }] of read) {
      const days = snapshots.get(key);
      const first = days?.[0];
      if (days === undefined || first === undefined) continue;
      const through = context.horizons?.find((h) => h.source === source && h.column === column);
      const horizon = through === undefined ? asOf : parseInstant(through.through);
      const limit = horizon < asOf ? horizon : asOf;
      const missing: string[] = [];
      const early: { bucket: string; last: string }[] = [];
      buckets.forEach((bucket, i) => {
        if (i === 0 && clipped) return;
        const end = bucketEnd(bucket, grain);
        if (end <= first || boundInstant(end, tz) > limit) return;
        const inside = days.filter((d) => d >= bucket && d < end);
        const last = inside[inside.length - 1];
        if (last === undefined) missing.push(bucket);
        else if (nextDay(last) !== end) early.push({ bucket, last });
      });
      const location = file
        ? {
            file: file.file,
            pointer: planned.pointer,
            ...file.document.locationOf(planned.pointer),
          }
        : {};
      const unit = grain.unit;
      if (missing.length > 0) {
        out.push({
          code: "HM4015",
          severity: "warning",
          message: `block "${block.id}" has ${missing.length} complete ${unit}${missing.length === 1 ? "" : "s"} with no snapshot of source "${source}" (from ${missing[0]}), shown as gaps`,
          ...location,
          help: "load the missing snapshots, or show the series at a coarser grain",
          docs: docsCommand("HM4015"),
        });
      }
      const [firstEarly] = early;
      if (firstEarly !== undefined) {
        out.push({
          code: "HM4015",
          severity: "warning",
          message: `block "${block.id}" reads ${early.length} complete ${unit}${early.length === 1 ? "" : "s"} of source "${source}" at a snapshot before the ${unit}'s last day (the ${unit} from ${firstEarly.bucket} at ${firstEarly.last})`,
          ...location,
          help: "load a snapshot on each period's last day, or read the value as of the snapshot shown",
          docs: docsCommand("HM4015"),
        });
      }
    }
  }
  return out;
}

/**
 * What the SQL of each SQL metric in a grouped flow query gives over no rows, by component id, for the
 * metrics without a row count (planner.ts): DuckDB runs the metric's own SQL over an empty set, so
 * coalesce(sum(x), 0) gives 0, count(distinct x) gives 0 and a sum gives null, which is left out.
 * Each component is null when the query fails, so no group, bucket or day is filled with a number
 * that may be wrong. Undefined when the query has no such metric or none gives a number.
 */
export async function emptyValues(
  executor: QueryExecutor,
  query: PlannedQuery,
  context: ExecutionContext,
): Promise<Record<string, number | null> | undefined> {
  if (query.evaluation !== undefined || query.dimensions.length === 0) return undefined;
  const sql = (c: MeasureComponent) => c.aggregate === "sql";
  const measures = query.measures.flatMap((m) =>
    m.rows === undefined && m.components.some(sql)
      ? [{ ...m, components: m.components.filter(sql) }]
      : [],
  );
  if (measures.length === 0) return undefined;
  const { id: _, orderBy: __, limit: ___, ...rest } = query;
  const shape = { ...rest, measures, dimensions: [], groupingSets: [[]], noRows: true as const };
  const components = measures.flatMap((m) => m.components);
  let row: unknown[];
  try {
    row = (await executor.execute({ id: queryId(shape), ...shape }, context)).rows[0] ?? [];
  } catch {
    return Object.fromEntries(components.map((c) => [c.id, null]));
  }
  const out: Record<string, number> = {};
  components.forEach((c, i) => {
    const value = row[i];
    if (typeof value === "number") out[c.id] = value;
  });
  return Object.keys(out).length === 0 ? undefined : out;
}

async function runQuery(
  executor: DashboardExecutor,
  query: PlannedQuery,
  contexts: (ExecutionContext | undefined)[],
): Promise<(QueryOutcome | undefined)[]> {
  const raw = readsRawSql(query);
  const keys = contexts.map((context, at) => {
    if (context === undefined) return undefined;
    const bounds = queryBounds(query, context);
    if (bounds === undefined) return undefined;
    if (raw) return `context ${at}`;
    try {
      const selects = query.params.flatMap((p) =>
        p.kind === "select"
          ? [Array.from(selectValues(p, context.bindings))]
          : p.kind === "segment"
            ? [
                segmentValues(p, context.bindings)
                  .filter((n) => p.segments.some((s) => s.name === n))
                  .sort(),
              ]
            : [],
      );
      return canonicalJson([bounds, selects]);
    } catch {
      return `context ${at}`;
    }
  });
  const distinct = [...new Set(keys.filter((key) => key !== undefined))];
  const runs = distinct.map((key) => contexts[keys.indexOf(key)] as ExecutionContext);
  const settle = (result: QueryResult): QueryOutcome => {
    try {
      return { result: checkedDates(query, result) };
    } catch (error) {
      return { error };
    }
  };
  const oneByOne = async () => {
    const out: QueryOutcome[] = [];
    for (const context of runs) {
      try {
        out.push(settle(await executor.execute(query, context)));
      } catch (error) {
        out.push({ error });
      }
    }
    return out;
  };
  let settled: QueryOutcome[];
  if (runs.length > 1 && !raw && executor.executeMany !== undefined) {
    try {
      settled = (await executor.executeMany(query, runs)).map(settle);
    } catch {
      settled = await oneByOne();
    }
  } else {
    settled = await oneByOne();
  }
  return keys.map((key) => (key === undefined ? undefined : settled[distinct.indexOf(key)]));
}

function checkedDates(query: PlannedQuery, result: QueryResult): QueryResult {
  query.dimensions.forEach((dimension, i) => {
    if (dimension.kind !== "time" && dimension.kind !== "cohort") return;
    const bad = result.rows.find(
      (row) =>
        row[i] !== null &&
        !(/^\d{4}-\d{2}-\d{2}$/.test(String(row[i])) && String(row[i]) <= SUPPORTED_DATES.last),
    );
    if (bad !== undefined) {
      throw new RangeError(
        `column "${dimension.column}" has dates in a bucket (${String(bad[i])}) outside the supported dates ${SUPPORTED_DATES.first} to ${SUPPORTED_DATES.last}`,
      );
    }
  });
  return result;
}

function largeResults(
  project: Project,
  dashboard: string,
  plan: QueryPlan,
  results: Map<string, QueryResult>,
): Diagnostic[] {
  const file = project.dashboards.get(dashboard);
  const out: Diagnostic[] = [];
  for (const block of plan.blocks) {
    const found = new Map<string, number>();
    const visit = (expression: MeasureExpression) => {
      for (const ref of expressionRefs(expression)) {
        for (const { metric, maxAbs } of results.get(ref.queryId)?.large ?? []) {
          if (metric !== ref.metric) continue;
          found.set(metric, Math.max(found.get(metric) ?? 0, maxAbs));
        }
      }
    };
    for (const readings of [
      block.measures,
      block.previous,
      block.sparkline,
      block.title?.measures,
      block.title?.previous,
    ]) {
      for (const expression of Object.values(readings ?? {})) visit(expression);
    }
    for (const [metric, maxAbs] of found) {
      out.push({
        code: "HM4004",
        severity: "warning",
        message: `metric "${metric}" in block "${block.blockId}" reaches ${maxAbs.toExponential(2)}; floating-point results keep 15 significant digits, so from ±1e13 on the cents are lost`,
        ...(file
          ? { file: file.file, pointer: block.pointer, ...file.document.locationOf(block.pointer) }
          : {}),
        help: "store the values in a larger unit (thousands), or as DECIMAL (Parquet) to keep them exact",
        docs: docsCommand("HM4004"),
      });
    }
  }
  return out;
}

/**
 * Turns a plan and its query results into DashboardData. Pure and deterministic: the same plan,
 * results and context give the same data, byte for byte. Totals come from each query's grand
 * total grouping set, never from summing rows; ratio rows match on grouping set and dimension
 * values with null as a real value; limit cuts leaf rows only.
 */
export function assemble(
  project: Project,
  plan: QueryPlan,
  results: ReadonlyMap<string, QueryResult>,
  context: ExecutionContext,
  textFit = true,
): ReturnType<typeof assembleWith> {
  return assembleWith(
    project,
    plan,
    results,
    context,
    pointMetrics(project),
    undefined,
    true,
    textFit,
  );
}

/** The metrics whose time nature is point-in-time, which assembly labels "as of". */
export function pointMetrics(project: Project): Set<string> {
  const specs = new Map<string, Metric>();
  for (const [name, file] of project.metrics) if (file.spec) specs.set(name, file.spec);
  return new Set([...specs.keys()].filter((name) => timeNature(name, specs) === "point"));
}

/** The metrics read at one edge of a window, with that edge (readEdge). */
export function readEdges(project: Project): Map<string, ReadEdge> {
  const specs = new Map<string, Metric>();
  for (const [name, file] of project.metrics) if (file.spec) specs.set(name, file.spec);
  return new Map(
    [...specs.keys()].flatMap((name) => {
      const edge = readEdge(name, specs);
      return edge === undefined ? [] : [[name, edge] as const];
    }),
  );
}
