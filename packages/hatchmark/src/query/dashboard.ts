import type { ParamBindings } from "../compiler/plan.js";
import { closestMatch, type Diagnostic, docsCommand } from "../diagnostics/index.js";
import {
  blockId,
  blockMetricNames,
  type DashboardFilter,
  DEFAULT_PERIOD,
  type Filter,
  foldColumn,
  groupAdditive,
  hasColumn,
  heatmapCategorySources,
  type LeafBlock,
  leafBlocks,
  mapCategorySources,
  metricSources,
  type Project,
  parseSpecFile,
  type SpecFile,
  titleMetrics,
} from "../spec/index.js";
import { rangeKey } from "../spec/units.js";
import { exposedColumns, exposedOf, unexposedColumns } from "./exposure.js";
import { type MetricQuery, QUERY_DEFAULT_LIMIT, type QueryShape, queryShape } from "./schema.js";

/** The name of the one-block dashboard a query is read through. */
export const QUERY_DASHBOARD = "query";
export const QUERY_DASHBOARD_FILE = `dashboards/${QUERY_DASHBOARD}.yaml`;
const SEGMENT_NAME = "query_filters";
const MAX_SEGMENTS = 4;

export interface QueryDashboard {
  /** The project with the query's dashboard (and its filter segment) in place of every dashboard. */
  project?: Project;
  shape: QueryShape;
  /** The ids of the blocks that answer the query, in metric order for single values. */
  blocks: string[];
  /** The metrics the answer shows: the query's, or on a block question the block's. */
  metrics?: string[];
  /** The page's filter state the query reads: its period filter set to the query's range when a reader could pick it. */
  bindings?: ParamBindings;
  /**
   * The blocks of the query's dashboard, run beside the query's own so that its filters and map
   * geographies apply exactly as on the page; only they decide a latest_data or latest_common_data
   * as-of.
   */
  page: string[];
  /**
   * For each metric that gets shares in a rows answer, the block that lists its smallest group, so a
   * negative group folded into Other still withholds the shares.
   */
  lowest?: Record<string, string>;
  /**
   * Whether the page's blocks show what a reader of the page sees, so a match may cite them: the
   * query reads the page at its defaults, with no range, as-of, filter or segment of its own, and no
   * comparison of its own on a single value.
   */
  citable: boolean;
  /** The segment file that holds the query's filters, when it has any. */
  segmentFile?: string;
  diagnostics: Diagnostic[];
}

function usage(message: string, extra: Partial<Diagnostic> = {}): Diagnostic {
  return { code: "HM0002", severity: "error", message, ...extra, docs: docsCommand("HM0002") };
}

function categorySources(project: Project, block: LeafBlock): string[] {
  if (block.type === "map") return mapCategorySources(project, block);
  if (block.type !== "heatmap") return [];
  return heatmapCategorySources(
    block,
    project.metrics,
    project.config.spec?.sources ?? {},
    project.columns,
  );
}

function freeName(base: string, taken: (name: string) => boolean): string {
  if (!taken(base)) return base;
  for (let i = 2; ; i++) if (!taken(`${base}_${i}`)) return `${base}_${i}`;
}

function filterColumnsMissingFromMetricSources(
  project: Project,
  query: MetricQuery,
  filters: Filter[],
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const exposed = exposedColumns(project);
  const columns = [...new Set(filters.map((f) => f.column))];
  for (const metric of query.metrics) {
    for (const source of [...metricSources(project, metric)].sort()) {
      const known = project.columns.get(source);
      for (const column of columns) {
        if (hasColumn(known, column) !== false) continue;
        out.push({
          code: "HM2018",
          severity: "error",
          message: `filter column "${column}" is not a column of source "${source}", which "${metric}" reads`,
          ...(known !== undefined ? { expected: exposedOf(project, exposed, [source]) } : {}),
          docs: docsCommand("HM2018"),
        });
      }
    }
  }
  return out;
}

function withoutNav(config: Project["config"]): Project["config"] {
  if (config.spec?.nav === undefined) return config;
  const { nav: _, ...spec } = config.spec;
  return { ...config, spec };
}

/**
 * The query as a dashboard: one KPI block per metric for single values, a line block for a series,
 * a table block for groups. The dashboard reads the query's period and, with "dashboard", that
 * page's period and filter defaults. The query's filters become one segment that is always on, so
 * they apply exactly as a segment does on a page. Every number then comes from the dashboard
 * planner, executor and assembly, with nothing computed on the side.
 */
export function queryDashboard(project: Project, asked: MetricQuery): QueryDashboard {
  const shape = queryShape(asked);
  const base = asked.dashboard === undefined ? undefined : project.dashboards.get(asked.dashboard);
  if (asked.dashboard !== undefined && base?.spec === undefined) {
    const names = [...project.dashboards.keys()].sort();
    const near = closestMatch(asked.dashboard, names);
    return {
      shape,
      blocks: [],
      page: [],
      citable: false,
      diagnostics: [
        usage(
          base === undefined
            ? `unknown dashboard "${asked.dashboard}"${near ? `; did you mean "${near}"?` : ""}`
            : `dashboard "${asked.dashboard}" has errors; run hatchmark check`,
          { expected: names },
        ),
      ],
    };
  }
  const spec = base?.spec;
  const all = leafBlocks(spec?.blocks ?? []).map(
    (p) => [p.block, blockId(p.block, p.index)] as const,
  );
  const target = all.find(([, id]) => shape === "block" && id === asked.block);
  if (shape === "block" && target === undefined) {
    const ids = all.map(([, id]) => id);
    const near = closestMatch(asked.block ?? "", ids);
    return {
      shape,
      blocks: [],
      page: [],
      citable: false,
      diagnostics: [
        usage(
          `unknown block "${asked.block}" on dashboard "${asked.dashboard}"${near ? `; did you mean "${near}"?` : ""}`,
          { expected: ids, help: "list_dashboards gives each dashboard's block ids" },
        ),
      ],
    };
  }
  const query: MetricQuery =
    target === undefined
      ? asked
      : {
          ...asked,
          metrics: [
            ...new Set([
              ...blockMetricNames(target[0]),
              ...titleMetrics("title" in target[0] ? target[0].title : undefined),
            ]),
          ].filter((m) => project.metrics.has(m)),
        };
  const period = spec?.period ?? DEFAULT_PERIOD;
  const own = spec?.filters ?? [];
  const segmentFilter = own.find((f) => f.type === "segment");
  const picker = own.find((f) => f.type === "period");
  const range = query.range;
  const picked =
    range === undefined || picker?.type !== "period"
      ? undefined
      : (picker.options.find((o) => rangeKey(o) === rangeKey(range)) ??
        (picker.custom !== false && typeof range === "object" && "start" in range
          ? range
          : undefined));
  const bindings: Record<string, unknown> =
    picker === undefined || picked === undefined ? {} : { [picker.id]: picked };
  const control = segmentFilter?.type === "segment" ? segmentFilter : undefined;
  const replaced =
    query.segments !== undefined &&
    control !== undefined &&
    query.segments.every((s) => control.segments.includes(s));
  const filters: DashboardFilter[] = own.filter(
    (f) =>
      f.type !== "segment" && (f.type !== "period" || range === undefined || picked !== undefined),
  );
  const compare =
    query.compare ?? (shape === "series" || shape === "rows" ? "none" : period.compare);
  const citable =
    query.range === undefined &&
    query.as_of === undefined &&
    (query.compare === undefined || shape === "series" || shape === "rows") &&
    query.filters === undefined &&
    query.segments === undefined;

  const bound = new Set<Filter>();
  for (const select of own) {
    if (select.type !== "select") continue;
    const onColumn = (query.filters ?? []).filter(
      (f) => foldColumn(f.column) === foldColumn(select.column),
    );
    const [only] = onColumn;
    if (only === undefined || onColumn.length > 1) continue;
    const values =
      only.op === "eq"
        ? [only.value]
        : only.op === "in" && (select.multiple === true || only.values.length === 1)
          ? only.values
          : undefined;
    const pickable = (v: unknown) =>
      select.options === undefined || select.options.some((o) => String(o) === String(v));
    if (values === undefined || !values.every(pickable)) continue;
    bindings[select.id] = select.multiple === true ? values : values[0];
    bound.add(only);
  }
  const userFilters = (query.filters ?? []).filter((f) => !bound.has(f));
  const checked = target === undefined ? (query.filters ?? []) : userFilters;
  const querySegments =
    target !== undefined && replaced
      ? []
      : (query.segments ?? []).flatMap((name) => project.segments.get(name)?.spec?.filters ?? []);
  const categories = target === undefined ? [] : categorySources(project, target[0]);
  const readsNothing =
    target !== undefined && query.metrics.length === 0 && categories.length === 0;
  const hidden = readsNothing
    ? []
    : unexposedColumns(project, { ...query, filters: checked }, categories);
  if (hidden.length > 0)
    return { shape, blocks: [], page: [], citable: false, diagnostics: hidden };
  const missing = filterColumnsMissingFromMetricSources(project, query, [
    ...checked,
    ...querySegments,
  ]);
  if (missing.length > 0)
    return { shape, blocks: [], page: [], citable: false, diagnostics: missing };

  const segments = new Map(project.segments);
  const on = [
    ...new Set(
      replaced ? (query.segments ?? []) : [...(control?.default ?? []), ...(query.segments ?? [])],
    ),
  ];
  let segmentFile: string | undefined;
  if (userFilters.length > 0) {
    const name = freeName(SEGMENT_NAME, (n) => segments.has(n));
    segmentFile = `segments/${name}.yaml`;
    segments.set(
      name,
      parseSpecFile(
        "segment",
        segmentFile,
        JSON.stringify({ label: "Query filters", filters: userFilters }),
      ),
    );
    on.push(name);
  }
  if (on.length > MAX_SEGMENTS) {
    return {
      shape,
      blocks: [],
      page: [],
      citable: false,
      diagnostics: [
        usage(
          `at most ${MAX_SEGMENTS} segments can be on at once, counting the dashboard's defaults and the query's filters; ${on.length} are`,
        ),
      ],
    };
  }
  if (on.length > 0) {
    const ids = new Set(filters.map((f) => f.id));
    filters.push({
      type: "segment",
      id: segmentFilter?.id ?? freeName("segments", (n) => ids.has(n)),
      segments: on,
      default: on,
    });
  }

  const onPage = citable && shape !== "block";
  const pageBlocks = onPage ? all.map(([b, id]) => ({ ...b, id })) : [];
  const page = onPage ? all.map(([, id]) => id) : [];
  const id = (name: string) => freeName(name, (n) => all.some(([, b]) => b === n));
  let blocks: Record<string, unknown>[];
  let lowest: Record<string, string> | undefined;
  const extra: Record<string, unknown>[] = [];
  if (target !== undefined) {
    blocks = [{ ...target[0], id: target[1] }];
  } else if (shape === "value") {
    blocks = query.metrics.map((metric, i) => ({
      type: "kpi",
      id: id(`value_${i}`),
      metric,
      compare,
    }));
  } else if (shape === "series") {
    blocks = [
      {
        type: "line",
        id: id("series"),
        metrics: query.metrics,
        grain: query.grain,
        ...(query.by?.[0] !== undefined ? { split: query.by[0] } : {}),
      },
    ];
  } else {
    const metrics = new Map(
      [...project.metrics].flatMap(([name, file]) =>
        file.spec === undefined ? [] : [[name, file.spec] as const],
      ),
    );
    const additive = query.metrics.filter((m) => groupAdditive(m, metrics));
    blocks = [
      {
        type: "table",
        id: id("rows"),
        by: query.by,
        metrics: query.metrics,
        ...(additive.length > 0 ? { percentOfTotal: additive } : {}),
        ...(query.sort !== undefined ? { sort: query.sort } : {}),
        limit: query.limit ?? QUERY_DEFAULT_LIMIT,
        other: true,
      },
    ];
    lowest = Object.fromEntries(
      additive.filter((m) => !query.by?.includes(m)).map((m) => [m, id(`lowest_${m}`)]),
    );
    for (const [metric, lowestId] of Object.entries(lowest)) {
      extra.push({
        type: "table",
        id: lowestId,
        by: query.by,
        metrics: [metric],
        sort: { by: metric, order: "asc" },
        limit: 1,
      });
    }
  }

  const dashboard = {
    title: query.metrics.join(", ") || (asked.block ?? QUERY_DASHBOARD),
    period: {
      asOf: query.as_of ?? period.asOf,
      range: picked === undefined ? (query.range ?? period.range) : period.range,
      compare: spec !== undefined && citable ? period.compare : compare,
    },
    ...(filters.length > 0 ? { filters } : {}),
    blocks: [...pageBlocks, ...blocks, ...extra],
  };
  const parsed: SpecFile<"dashboard"> = parseSpecFile(
    "dashboard",
    QUERY_DASHBOARD_FILE,
    JSON.stringify(dashboard),
  );
  return {
    project: {
      ...project,
      config: withoutNav(project.config),
      dashboards: new Map([[QUERY_DASHBOARD, parsed]]),
      segments,
    },
    shape,
    blocks: blocks.map((b) => String(b.id)),
    metrics: query.metrics,
    bindings,
    page,
    citable,
    ...(lowest !== undefined ? { lowest } : {}),
    ...(segmentFile !== undefined ? { segmentFile } : {}),
    diagnostics: [],
  };
}
