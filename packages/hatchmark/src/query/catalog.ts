import { closestMatch, type Diagnostic, docsCommand } from "../diagnostics/index.js";
import {
  blockId,
  blockMetricNames,
  DEFAULT_PERIOD,
  type Filter,
  type Format,
  groupAdditive,
  hasColumn,
  leafBlocks,
  type Metric,
  metricSources,
  type Project,
  timeNature,
} from "../spec/index.js";
import type { QueryAnswer } from "./answer.js";
import { exposedColumns, exposedOf } from "./exposure.js";
import type { MetricQuery } from "./schema.js";

export const CATALOG_FORMAT_VERSION = "1";
export const CATALOG_MAX_VALUES = 20;
const GRAINS = ["day", "week", "month", "quarter", "year"] as const;

type Nature = "flow" | "point" | "static" | "mixed";

export interface MetricEntry {
  name: string;
  label: string;
  type: Metric["type"];
  format: Format["type"];
  better: Metric["better"];
  timed: boolean;
  nature?: Nature;
  dashboards: string[];
}

export interface MetricList {
  format_version: string;
  project: string;
  metrics: MetricEntry[];
  segments: { name: string; label: string }[];
  diagnostics: Diagnostic[];
}

export interface MetricColumn {
  name: string;
  /** Up to 20 distinct values the column holds in the metric's sources, when the data was read. */
  values?: (string | number | boolean)[];
  more_values?: boolean;
}

export interface MetricDescription {
  format_version: string;
  metric: string;
  label: string;
  definition: { file: string; summary: string; spec: Metric };
  format: Format;
  better: Metric["better"];
  additive: boolean;
  nature?: Nature;
  time?: { column?: string; grains: string[] };
  sources: { name: string; type: string }[];
  columns: MetricColumn[];
  segments: string[];
  targets: { id: string; label?: string; grain: string }[];
  used_by: { dashboard: string; block: string; type: string }[];
  diagnostics: Diagnostic[];
}

export interface DashboardEntry {
  name: string;
  title: string;
  description?: string;
  period: { asOf?: unknown; range?: unknown; compare?: unknown };
  filters: unknown[];
  blocks: { id: string; type: string; title: string | null; metrics: string[] }[];
}

export interface DashboardList {
  format_version: string;
  project: string;
  dashboards: DashboardEntry[];
  diagnostics: Diagnostic[];
}

function usage(message: string, extra: Partial<Diagnostic> = {}): Diagnostic {
  return { code: "HM0002", severity: "error", message, ...extra, docs: docsCommand("HM0002") };
}

function validMetrics(project: Project): Map<string, Metric> {
  return new Map(
    [...project.metrics].flatMap(([name, file]) =>
      file.spec === undefined ? [] : [[name, file.spec] as const],
    ),
  );
}

function natureOf(name: string, metrics: ReadonlyMap<string, Metric>): Nature | undefined {
  return timeNature(name, metrics);
}

function usedBy(project: Project, metric: string): MetricDescription["used_by"] {
  const out: MetricDescription["used_by"] = [];
  for (const [dashboard, file] of [...project.dashboards].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const placed of leafBlocks(file.spec?.blocks ?? [])) {
      if (!blockMetricNames(placed.block).includes(metric)) continue;
      out.push({ dashboard, block: blockId(placed.block, placed.index), type: placed.block.type });
    }
  }
  return out;
}

function matchesSearch(search: string | undefined, fields: (string | undefined)[]): boolean {
  if (search === undefined) return true;
  const text = fields
    .filter((f) => f !== undefined)
    .join(" ")
    .toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .every((w) => text.includes(w));
}

/** The project's metrics and segments, read from its files only. */
export function listMetrics(project: Project, options: { search?: string } = {}): MetricList {
  const metrics = validMetrics(project);
  const diagnostics: Diagnostic[] = [];
  const entries: MetricEntry[] = [];
  for (const name of [...project.metrics.keys()].sort()) {
    const spec = metrics.get(name);
    if (spec === undefined) {
      diagnostics.push(
        usage(`metric "${name}" has errors; run hatchmark check`, { severity: "warning" }),
      );
      continue;
    }
    if (!matchesSearch(options.search, [name, spec.label])) continue;
    const nature = natureOf(name, metrics);
    entries.push({
      name,
      label: spec.label,
      type: spec.type,
      format: spec.format.type,
      better: spec.better,
      timed: nature !== undefined && nature !== "static",
      ...(nature !== undefined ? { nature } : {}),
      dashboards: [...new Set(usedBy(project, name).map((u) => u.dashboard))],
    });
  }
  return {
    format_version: CATALOG_FORMAT_VERSION,
    project: project.config.spec?.name ?? "",
    metrics: entries,
    segments: [...project.segments]
      .flatMap(([name, file]) =>
        file.spec === undefined ? [] : [{ name, label: file.spec.label }],
      )
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
    diagnostics,
  };
}

function filterText(filter: Filter): string {
  const literal = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : String(v));
  switch (filter.op) {
    case "eq":
      return `${filter.column} = ${literal(filter.value)}`;
    case "neq":
      return `${filter.column} <> ${literal(filter.value)}`;
    case "gt":
      return `${filter.column} > ${literal(filter.value)}`;
    case "gte":
      return `${filter.column} >= ${literal(filter.value)}`;
    case "lt":
      return `${filter.column} < ${literal(filter.value)}`;
    case "lte":
      return `${filter.column} <= ${literal(filter.value)}`;
    case "in":
      return `${filter.column} in (${filter.values.map(literal).join(", ")})`;
    case "not_in":
      return `${filter.column} not in (${filter.values.map(literal).join(", ")})`;
    case "is_null":
      return `${filter.column} is null `.trimEnd();
    case "not_null":
      return `${filter.column} is not null`;
    case "between":
      return `${filter.column} between ${literal(filter.from)} and ${literal(filter.to)}`;
    case "in_table":
      return `${filter.column} in ${filter.table}.${filter.key}`;
    case "not_in_table":
      return `${filter.column} not in ${filter.table}.${filter.key}`;
  }
}

/** One sentence that says how a metric is computed, built from its spec alone. */
export function metricSummary(metric: Metric): string {
  const where = (filters: Filter[] | undefined, segments: string[] | undefined) =>
    [
      ...(filters !== undefined && filters.length > 0
        ? [` where ${filters.map(filterText).join(" and ")}`]
        : []),
      ...(segments !== undefined && segments.length > 0
        ? [` in segment ${segments.join(", ")}`]
        : []),
    ].join(",");
  const placed = (time: string | undefined) =>
    time === undefined ? ", over all rows regardless of time" : `, placed in time by ${time}`;
  switch (metric.type) {
    case "aggregate": {
      const of = metric.column ?? metric.value;
      const what =
        metric.aggregate === "count" && of === undefined
          ? "Count of rows"
          : `${
              {
                sum: "Sum of",
                count: "Count of",
                count_distinct: "Count of distinct",
                avg: "Average of",
                min: "Minimum of",
                max: "Maximum of",
                median: "Median of",
              }[metric.aggregate]
            } ${of}`;
      const time =
        metric.active !== undefined
          ? `, counting rows active from ${metric.active.from} to ${metric.active.to}`
          : placed(metric.time);
      const over =
        metric.over_time !== undefined && metric.over_time !== "sum"
          ? `; each period reads the ${
              { last: "last", first: "first", avg: "average", min: "minimum", max: "maximum" }[
                metric.over_time
              ]
            } snapshot${metric.entity !== undefined ? ` per ${metric.entity}` : ""}`
          : "";
      const trailing =
        metric.trailing !== undefined
          ? `; each point sums the trailing ${Object.entries(metric.trailing)
              .map(([unit, n]) => `${n} ${unit}`)
              .join(" ")}`
          : "";
      const scale = metric.scale !== undefined ? `, times ${metric.scale}` : "";
      return `${what} over ${metric.table}${where(metric.filters, metric.segments)}${time}${over}${trailing}${scale}.`;
    }
    case "ratio":
      return `${metric.numerator} divided by ${metric.denominator}.`;
    case "sql":
      return `SQL expression ${JSON.stringify(metric.sql.trim())} over ${metric.table}${where(metric.filters, metric.segments)}${placed(metric.time)}.`;
    case "formula":
      return `Formula ${metric.expr}.`;
    case "per_entity":
      return `${metric.aggregate === "count" ? "Count of" : "Sum over"} ${metric.key} entities of ${metric.of}${metric.where !== undefined ? ` where ${metric.where}` : ""}, compared with ${Object.entries(
        metric.prior,
      )
        .map(([unit, n]) => `${n} ${unit}`)
        .join(" ")} earlier.`;
  }
}

/**
 * Everything an agent needs to ask a correct question about one metric. With answer, each column
 * also lists up to 20 values it holds, read through the metric query path.
 */
export async function describeMetric(
  project: Project,
  name: string,
  answer?: (query: MetricQuery) => Promise<{ answer?: QueryAnswer; diagnostics: Diagnostic[] }>,
): Promise<{ description?: MetricDescription; diagnostics: Diagnostic[] }> {
  const metrics = validMetrics(project);
  const spec = metrics.get(name);
  if (spec === undefined) {
    const names = [...metrics.keys()].sort();
    const near = closestMatch(name, names);
    return {
      diagnostics: [
        usage(
          project.metrics.has(name)
            ? `metric "${name}" has errors; run hatchmark check`
            : `unknown metric "${name}"${near ? `; did you mean "${near}"?` : ""}`,
          { expected: names },
        ),
      ],
    };
  }
  const sources = [...metricSources(project, name)].sort();
  const configured = project.config.spec?.sources ?? {};
  const nature = natureOf(name, metrics);
  const timed = nature !== undefined && nature !== "static";
  const time = "time" in spec ? spec.time : undefined;
  const columns: MetricColumn[] = exposedOf(project, exposedColumns(project), sources).map(
    (column) => ({ name: column }),
  );
  const diagnostics: Diagnostic[] = [];
  if (answer !== undefined) {
    for (const column of columns) {
      const read = await answer({
        metrics: [name],
        by: [column.name],
        range: "all_time",
        sort: { by: column.name, order: "asc" },
        limit: CATALOG_MAX_VALUES,
      });
      const rows = read.answer?.rows;
      if (rows === undefined) {
        diagnostics.push(...read.diagnostics.filter((d) => d.severity === "error"));
        continue;
      }
      column.values = rows.items.flatMap((item) => {
        const v = item.key[column.name];
        return v === null || v === undefined ? [] : [v];
      });
      column.more_values = rows.other !== undefined;
    }
  }
  const format =
    spec.format.type === "currency"
      ? { ...spec.format, currency: spec.format.currency ?? project.config.spec?.currency ?? "USD" }
      : spec.format;
  return {
    description: {
      format_version: CATALOG_FORMAT_VERSION,
      metric: name,
      label: spec.label,
      definition: {
        file: project.metrics.get(name)?.file ?? `metrics/${name}.yaml`,
        summary: metricSummary(spec),
        spec,
      },
      format,
      better: spec.better,
      additive: groupAdditive(name, metrics),
      ...(nature !== undefined ? { nature } : {}),
      ...(timed
        ? { time: { ...(time !== undefined ? { column: time } : {}), grains: [...GRAINS] } }
        : {}),
      sources: sources.map((s) => ({ name: s, type: configured[s]?.type ?? "unknown" })),
      columns,
      segments: [...project.segments]
        .filter(([, file]) => {
          const filters = file.spec?.filters;
          if (filters === undefined) return false;
          return sources.every((s) =>
            filters.every((f) => hasColumn(project.columns.get(s), f.column) !== false),
          );
        })
        .map(([s]) => s)
        .sort(),
      targets: (spec.targets ?? []).map((t) => ({
        id: t.id,
        label: t.label ?? t.id,
        grain: t.grain,
      })),
      used_by: usedBy(project, name),
      diagnostics,
    },
    diagnostics,
  };
}

/** The project's dashboards with their period, filters and blocks, read from its files only. */
export function listDashboards(project: Project): DashboardList {
  const diagnostics: Diagnostic[] = [];
  const dashboards: DashboardEntry[] = [];
  for (const name of [...project.dashboards.keys()].sort()) {
    const spec = project.dashboards.get(name)?.spec;
    if (spec === undefined) {
      diagnostics.push(
        usage(`dashboard "${name}" has errors; run hatchmark check`, { severity: "warning" }),
      );
      continue;
    }
    dashboards.push({
      name,
      title: spec.title,
      ...(spec.description !== undefined ? { description: spec.description } : {}),
      period: { ...DEFAULT_PERIOD, ...spec.period },
      filters: spec.filters ?? [],
      blocks: leafBlocks(spec.blocks).map((placed) => ({
        id: blockId(placed.block, placed.index),
        type: placed.block.type,
        title:
          "title" in placed.block && placed.block.title !== undefined ? placed.block.title : null,
        metrics: [...new Set(blockMetricNames(placed.block))],
      })),
    });
  }
  return {
    format_version: CATALOG_FORMAT_VERSION,
    project: project.config.spec?.name ?? "",
    dashboards,
    diagnostics,
  };
}
