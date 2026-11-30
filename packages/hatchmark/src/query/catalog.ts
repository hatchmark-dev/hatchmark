import { closestMatch, type Diagnostic, docsCommand } from "../diagnostics/index.js";
import {
  blockId,
  blockMetricNames,
  DEFAULT_PERIOD,
  type Expr,
  type Filter,
  type Format,
  groupAdditive,
  hasColumn,
  leafBlocks,
  type Metric,
  metricSources,
  type Project,
  parseExpr,
  timeNature,
} from "../spec/index.js";
import { exposedColumns, isExposed, queryableColumns } from "./exposure.js";
import { outboundDiagnostics } from "./outbound.js";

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
  /** Up to 20 distinct non-null values the column holds over all rows of the metric's sources, as text. */
  values?: string[];
  more_values?: boolean;
}

export interface MetricDescription {
  format_version: string;
  metric: string;
  label: string;
  definition: { file: string; summary: string };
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
    diagnostics: outboundDiagnostics(diagnostics),
  };
}

/** A formula rebuilt from its parse, or undefined when it names anything but known metrics. */
function exprText(expr: Expr, known: ReadonlySet<string>): string | undefined {
  switch (expr.kind) {
    case "number":
      return String(expr.value);
    case "ref":
      return known.has(expr.name) ? expr.name : undefined;
    case "unary": {
      const arg = exprText(expr.arg, known);
      return arg === undefined ? undefined : `${expr.op === "-" ? "-" : "not "}${arg}`;
    }
    case "binary": {
      const left = exprText(expr.left, known);
      const right = exprText(expr.right, known);
      return left === undefined || right === undefined
        ? undefined
        : `(${left} ${expr.op} ${right})`;
    }
    case "call": {
      const args = expr.args.map((a) => exprText(a, known));
      return args.some((a) => a === undefined) ? undefined : `${expr.fn}(${args.join(", ")})`;
    }
    default:
      return undefined;
  }
}

const span = (duration: Record<string, number | undefined>) =>
  Object.entries(duration)
    .filter(([, n]) => n !== undefined)
    .map(([unit, n]) => `${n} ${unit}`)
    .join(" ");

/**
 * One sentence that says how a metric is computed, built from its spec alone. It names the
 * metric's own measure, time, entity and key columns and the columns its filters use, which the
 * project already shows. It never quotes an expression or a filter value: SQL and row expressions
 * can name any column, and values are data.
 */
export function metricSummary(metric: Metric, known: ReadonlySet<string> = new Set()): string {
  const where = (filters: Filter[] | undefined, segments: string[] | undefined) =>
    [
      ...(filters !== undefined && filters.length > 0
        ? [` filtered on ${[...new Set(filters.map((f) => f.column))].join(", ")}`]
        : []),
      ...(segments !== undefined && segments.length > 0
        ? [` in segment ${segments.join(", ")}`]
        : []),
    ].join(",");
  const placed = (time: string | undefined) =>
    time === undefined ? ", over all rows regardless of time" : `, placed in time by ${time}`;
  switch (metric.type) {
    case "aggregate": {
      const of = metric.column ?? (metric.value !== undefined ? "a row expression" : undefined);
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
          ? ", counting the rows active in each period"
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
          ? `; each point sums the trailing ${span(metric.trailing)}`
          : "";
      const scale = metric.scale !== undefined ? `, times ${metric.scale}` : "";
      return `${what} over ${metric.table}${where(metric.filters, metric.segments)}${time}${over}${trailing}${scale}.`;
    }
    case "ratio":
      return `${metric.numerator} divided by ${metric.denominator}.`;
    case "sql":
      return `A SQL expression over ${metric.table}${where(metric.filters, metric.segments)}${placed(metric.time)}.`;
    case "formula": {
      const parsed = parseExpr(metric.expr, "formula");
      const shown = parsed.ok ? exprText(parsed.expr, known) : undefined;
      if (shown === undefined) return "A formula over other metrics.";
      return `Formula ${parsed.ok && parsed.expr.kind === "binary" ? shown.slice(1, -1) : shown}.`;
    }
    case "per_entity":
      return `${metric.aggregate === "count" ? "Count of" : "Sum over"} ${metric.key} entities of ${metric.of}${metric.where !== undefined ? " that meet a condition" : ""}, compared with ${span(metric.prior)} earlier.`;
  }
}

/**
 * Up to limit distinct non-null values of each column over all rows of a source, as text, and
 * whether it holds more. Hosts read them with a dedicated DISTINCT query, never through a metric.
 */
export type ColumnValues = (
  source: string,
  columns: readonly string[],
  limit: number,
) => Promise<Record<string, { values: string[]; more: boolean }>>;

/**
 * Everything an agent needs to ask a correct question about one metric. With values, each column
 * also lists up to 20 values it holds in the metric's sources.
 */
export async function describeMetric(
  project: Project,
  name: string,
  values?: ColumnValues,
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
  const columns: MetricColumn[] = queryableColumns(project, sources).map((column) => ({
    name: column,
  }));
  const diagnostics: Diagnostic[] = [];
  if (values !== undefined && columns.length > 0) {
    const read = new Map<string, { values: string[]; more: boolean }[]>();
    const failed = new Set<string>();
    for (const source of sources) {
      const held = columns
        .map((c) => c.name)
        .filter((c) => hasColumn(project.columns.get(source), c) !== false);
      if (held.length === 0) continue;
      try {
        const got = await values(source, held, CATALOG_MAX_VALUES);
        for (const c of held) {
          const entry = got[c];
          if (entry === undefined) failed.add(c);
          else read.set(c, [...(read.get(c) ?? []), entry]);
        }
      } catch {
        for (const c of held) failed.add(c);
      }
    }
    for (const [at, column] of columns.entries()) {
      if (failed.has(column.name)) {
        diagnostics.push({
          code: "HM2015",
          severity: "warning",
          message: `the values of column "${column.name}" could not be read`,
          pointer: `/columns/${at}`,
          help: "run hatchmark data describe on the source to see the error",
          docs: docsCommand("HM2015"),
        });
        continue;
      }
      const reads = read.get(column.name) ?? [];
      const all = [...new Set(reads.flatMap((r) => r.values))];
      column.values = all.slice(0, CATALOG_MAX_VALUES);
      column.more_values = all.length > CATALOG_MAX_VALUES || reads.some((r) => r.more);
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
        summary: metricSummary(spec, new Set(metrics.keys())),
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
        ...(t.label !== undefined ? { label: t.label } : {}),
        grain: t.grain,
      })),
      used_by: usedBy(project, name),
      diagnostics: outboundDiagnostics(diagnostics),
    },
    diagnostics: outboundDiagnostics(diagnostics),
  };
}

/** The project's dashboards with their period, filters and blocks, read from its files only. */
export function listDashboards(project: Project): DashboardList {
  const exposed = exposedColumns(project);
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
    const blocks = leafBlocks(spec.blocks).map((placed) => ({
      id: blockId(placed.block, placed.index),
      type: placed.block.type,
      title:
        "title" in placed.block && placed.block.title !== undefined ? placed.block.title : null,
      metrics: [...new Set(blockMetricNames(placed.block))],
    }));
    const sources = new Set(
      blocks.flatMap((b) =>
        b.metrics.flatMap((m) => (project.metrics.has(m) ? [...metricSources(project, m)] : [])),
      ),
    );
    dashboards.push({
      name,
      title: spec.title,
      ...(spec.description !== undefined ? { description: spec.description } : {}),
      period: { ...DEFAULT_PERIOD, ...spec.period },
      filters: (spec.filters ?? []).filter(
        (f) =>
          f.type !== "select" ||
          [...sources].some(
            (s) =>
              isExposed(exposed, s, f.column) &&
              hasColumn(project.columns.get(s), f.column) !== false,
          ),
      ),
      blocks,
    });
  }
  return {
    format_version: CATALOG_FORMAT_VERSION,
    project: project.config.spec?.name ?? "",
    dashboards,
    diagnostics: outboundDiagnostics(diagnostics),
  };
}
