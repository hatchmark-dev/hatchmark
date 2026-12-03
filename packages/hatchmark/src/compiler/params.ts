import type { SelectValue } from "@hatchmark/render/spec-types.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { matchRegion, regionName } from "../geo/aliases.js";
import {
  blockId,
  blockMetricNames,
  dashboardDependencies,
  type GeographyId,
  hasColumn,
  leafBlocks,
  type Metric,
  metricSources,
  type Project,
} from "../spec/index.js";
import { columnKind, crossfilterColumns } from "./crossfilter.js";
import type { ParamBindings, PlannedParam, PlanParam } from "./plan.js";

/**
 * Resolves a dashboard's filters into self-contained plan parameters. A select filter binds to
 * every source the dashboard reads whose columns include it, or whose columns are unknown (check
 * reports multi-source blocks it cannot confirm, HM2013). Columns match case-insensitively, as DuckDB
 * resolves identifiers. A period filter windows every time
 * column the dashboard's metrics use. When the project plans crossfilter, a single select filter
 * per crossfilterColumns entry follows the dashboard's own filters, unbound by default. Pure and
 * deterministic: sources and columns are sorted.
 */
export function resolveParams(
  project: Project,
  dashboard: string,
  geographies?: Readonly<Record<string, readonly GeographyId[]>>,
): PlanParam[] {
  const spec = project.dashboards.get(dashboard)?.spec;
  if (spec === undefined) return [];
  const deps = dashboardDependencies(project, dashboard);
  const sources = [...deps.sources]
    .filter((s) => Object.hasOwn(project.config.spec?.sources ?? {}, s))
    .sort();
  const timeColumns: Record<string, string[]> = {};
  for (const name of [...deps.metrics].sort()) {
    const metric: Metric | undefined = project.metrics.get(name)?.spec;
    if (metric === undefined || (metric.type !== "aggregate" && metric.type !== "sql")) continue;
    if (metric.time === undefined) continue;
    const list = timeColumns[metric.table] ?? [];
    if (!list.includes(metric.time)) list.push(metric.time);
    timeColumns[metric.table] = list.sort();
  }
  const geosOf = (id: string, column: string): GeographyId[] =>
    geographies !== undefined
      ? [...(geographies[id] ?? [])]
      : [
          ...new Set(
            leafBlocks(spec.blocks).flatMap(({ block: b }) =>
              b.type === "map" && b.region.toLowerCase() === column.toLowerCase() ? [b.geo] : [],
            ),
          ),
        ].sort();
  const bound = (column: string) =>
    sources.filter((s) => hasColumn(project.columns.get(s), column) !== false);
  const crossfilter = crossfilterColumns(project, dashboard).map(
    ({ id, column, blocks, kind }): PlanParam => {
      const pickers = leafBlocks(spec.blocks).filter(({ block, index }) =>
        blocks.includes(blockId(block, index)),
      );
      const geos = pickers.some(({ block }) => block.type === "map") ? geosOf(id, column) : [];
      return {
        id,
        kind: "select",
        column,
        operator: "in",
        multiple: false,
        default: [],
        sources: bound(column).filter((source) => {
          const own = columnKind(project, source, column);
          return own === undefined || kind === undefined || own === kind;
        }),
        ...(geos.length === 0 ? {} : { geos }),
        crossfilter: blocks,
      };
    },
  );
  const filters = (spec.filters ?? []).flatMap((filter): PlanParam[] => {
    if (filter.type === "grain") return [];
    if (filter.type === "period") {
      return [
        {
          id: filter.id,
          kind: "period",
          options: filter.options,
          default: filter.default,
          columns: timeColumns,
        },
      ];
    }
    if (filter.type === "segment") {
      return [
        {
          id: filter.id,
          kind: "segment",
          label: filter.label ?? "Segments",
          segments: filter.segments.map((name) => {
            const segment = project.segments.get(name)?.spec;
            const filters = segment?.filters ?? [];
            const bound = sources.filter((s) =>
              filters.every((f) => hasColumn(project.columns.get(s), f.column) !== false),
            );
            return { name, label: segment?.label ?? name, filters, sources: bound };
          }),
          default: filter.default ?? [],
        },
      ];
    }
    const fallback = filter.default ?? filter.options?.slice(0, 1);
    const geos = geosOf(filter.id, filter.column);
    return [
      {
        id: filter.id,
        kind: "select",
        column: filter.column,
        operator: "in",
        multiple: filter.multiple === true,
        default: fallback === undefined ? [] : Array.isArray(fallback) ? fallback : [fallback],
        ...(filter.options === undefined ? {} : { options: filter.options }),
        sources: bound(filter.column),
        ...(geos.length === 0 ? {} : { geos }),
      },
    ];
  });
  return [...filters, ...crossfilter];
}

/**
 * The dashboard filters one query applies, in dashboard order, each with its column and default:
 * select filters bound to the query's source, and period filters that window its time column.
 */
export function paramsForQuery(
  params: PlanParam[],
  source: string,
  timeColumn: string | undefined,
): PlannedParam[] {
  return params.flatMap((param): PlannedParam[] => {
    if (param.kind === "select") {
      if (!param.sources.includes(source)) return [];
      const { id, kind, column, operator, multiple, geos } = param;
      return [
        {
          id,
          kind,
          source,
          column,
          operator,
          multiple,
          default: param.default,
          ...(geos === undefined ? {} : { geos }),
        },
      ];
    }
    if (param.kind === "segment") {
      const segments = param.segments
        .filter((s) => s.sources.includes(source))
        .map(({ name, filters }) => ({ name, filters }));
      if (segments.length === 0) return [];
      const names = param.segments.map((s) => s.name);
      return [{ id: param.id, kind: "segment", source, segments, names, default: param.default }];
    }
    if (timeColumn === undefined || param.columns[source]?.includes(timeColumn) !== true) return [];
    return [{ id: param.id, kind: "period", source, column: timeColumn, default: param.default }];
  });
}

/**
 * The values a select filter keeps rows for in one execution: the bound value or values, else the
 * default. Empty means no filter (every row), whether bound as [] or defaulted. Throws when the
 * binding is not a scalar or an array of scalars, or binds several values to a single select.
 */
export function selectValues(
  param: PlannedParam & { kind: "select" },
  bindings: ParamBindings,
): (string | number | boolean)[] {
  const bound = bindings[param.id];
  if (bound === undefined) return param.default;
  const values = Array.isArray(bound) ? bound : [bound];
  const scalar = (v: unknown): v is string | number | boolean =>
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v));
  if (!values.every(scalar)) {
    throw new TypeError(
      `select filter "${param.id}" is bound to ${JSON.stringify(bound)}, not scalar values`,
    );
  }
  if (!param.multiple && values.length > 1) {
    throw new TypeError(
      `select filter "${param.id}" takes one value, but ${values.length} are bound`,
    );
  }
  return values;
}

/**
 * The segments a segment filter turns on in one execution: the bound names, else the default.
 * Throws when the binding is not an array of the filter's segment names (names: all of them, also
 * those a query's source does not bind).
 */
export function segmentValues(
  param: { id: string; default: string[]; names: readonly string[] },
  bindings: ParamBindings,
): string[] {
  const bound = bindings[param.id];
  if (bound === undefined) return param.default;
  const names = new Set(param.names);
  if (!Array.isArray(bound) || !bound.every((v) => typeof v === "string" && names.has(v))) {
    throw new TypeError(
      `segment filter "${param.id}" is bound to ${JSON.stringify(bound)}, not a list of its segments`,
    );
  }
  return bound;
}

export type { SelectValue };

/**
 * HM3007 for each listed option of a select filter that names the same map region as an earlier
 * one under another spelling, since both would fall under one choice. Only filters the page shows
 * (bound to a source the dashboard reads) are checked, and none whose id another filter repeats.
 * Pure: it reads only the spec.
 */
export function repeatedRegionOptions(project: Project, dashboard: string): Diagnostic[] {
  const file = project.dashboards.get(dashboard);
  const ids = (file?.spec?.filters ?? []).map((f) => f.id);
  return resolveParams(project, dashboard).flatMap((param) => {
    if (
      param.kind !== "select" ||
      param.options === undefined ||
      param.geos === undefined ||
      param.sources.length === 0 ||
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
          ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
          help: "list each region once",
          docs: docsCommand("HM3007"),
        },
      ];
    });
  });
}

/**
 * The option a select value falls under. Values that name the same region in each of the filter's
 * geographies are one option, under the region's name, or its id when the name names other regions
 * too (`CA` names California and Canada, `California` only California), so every spelling of a
 * region is one option and the option's text keeps all of them. Other values are their own text.
 */
export function optionKey(value: SelectValue, geos: readonly GeographyId[] | undefined): string {
  const regions = (v: SelectValue) =>
    (geos ?? []).map((geo) => {
      const match = matchRegion(geo, v);
      return match.kind === "matched" || match.kind === "not_drawn" ? match.id : null;
    });
  const own = regions(value);
  const at = own.findIndex((id) => id !== null);
  if (at === -1) return String(value);
  const geo = (geos ?? [])[at] as GeographyId;
  const id = own[at] as string;
  const same = (v: string) => regions(v).every((other, i) => other === own[i]);
  return [regionName(geo, id) ?? id, id].find(same) ?? String(value);
}
