import { type Filter, type ResolvedGrain, WEEKDAYS } from "../spec/index.js";
import {
  datesSplitAt,
  dayAtOrAfter,
  firstAtWall,
  formatWall,
  parseInstant,
  toLocal,
} from "./instants.js";
import { segmentValues, selectValues } from "./params.js";
import type { ExecutionContext, MeasureComponent, PlannedQuery } from "./plan.js";
import { column, isTimestamp, quote, type SqlSource } from "./sql.js";
import { bucketEnd, bucketStart, queryBounds, timeBuckets } from "./windows.js";

/**
 * A planned query as one PostgreSQL statement, for a source read with read: aggregate. Each result
 * column is text in the layout querySql gives the same query (dimensions, components, GROUPING()),
 * so the caller casts it to the type DuckDB would have computed. Every part is exact and
 * independent of row order, or the query is not pushed and reason says why.
 */
export type PushedQuery = { text: string } | { reason: string };

/** The first and last value of a time column, as UTC instants or dates, for unbounded windows. */
export interface ColumnExtent {
  first?: string;
  last?: string;
}

const INTEGER = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT)$/;
const EXACT = (type: string) => INTEGER.test(type) || type.startsWith("DECIMAL");
const TEMPORAL = (type: string) => type === "DATE" || isTimestamp(type);

class NotPushed extends Error {}

function refuse(reason: string): never {
  throw new NotPushed(reason);
}

// DuckDB compares the copy's text by its bytes; PostgreSQL compares citext, enums and columns with a
// nondeterministic collation by other rules, which text in the "C" collation does not follow.
const bytes = (sql: string) => `(CAST(${sql} AS text) COLLATE "C")`;

const text = (value: string) =>
  `convert_from(decode('${Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, "0")).join("")}', 'hex'), 'UTF8')`;

const dateLiteral = (date: string) => `DATE '${date}'`;

/** Microsecond text of a UTC instant, rounded up as the DuckDB route rounds a nanosecond bound. */
function microInstant(ns: bigint): string {
  const up = ns + ((1000n - (ns % 1000n)) % 1000n);
  return formatWall(up).slice(0, 26);
}

export function columnsNeedingExtent(query: PlannedQuery): string[] {
  return [...new Set(query.dimensions.flatMap((d) => (d.kind === "time" ? [d.column] : [])))];
}

export function pushdownSql(
  source: SqlSource,
  query: PlannedQuery,
  context: ExecutionContext,
  extents: Readonly<Record<string, ColumnExtent>>,
): PushedQuery {
  try {
    return { text: render(source, query, context, extents) };
  } catch (error) {
    if (error instanceof NotPushed) return { reason: error.message };
    throw error;
  }
}

function render(
  source: SqlSource,
  query: PlannedQuery,
  context: ExecutionContext,
  extents: Readonly<Record<string, ColumnExtent>>,
): string {
  if (query.evaluation !== undefined) refuse("a snapshot metric is evaluated over each snapshot");
  if (query.among !== undefined) refuse("an Other row reads the rows of the groups it folds");
  if (query.noRows) refuse("the query reads no rows");
  if (query.tables !== undefined) refuse("an in_table filter reads another source");
  if (query.orderBy !== undefined || query.limit !== undefined)
    refuse("the query is ordered or limited");
  const naive = (name: string) => {
    const { type } = column(source, name);
    if (type === "TIMESTAMP_NS") refuse(`column "${name}" has nanosecond timestamps`);
    if (
      isTimestamp(type) &&
      type !== "TIMESTAMP WITH TIME ZONE" &&
      (source.timezone ?? "UTC") !== "UTC"
    ) {
      refuse(`column "${name}" holds wall-clock times in ${source.timezone}`);
    }
    return type;
  };
  const bounds = queryBounds(query, context);
  if (bounds === undefined) refuse("the comparison has no window");
  if (bounds.until !== undefined) refuse("a horizon falls inside a repeated hour of its last day");
  const zone = context.timezone;

  const atOrAfter = (name: string, ns: bigint): { left: string; right: string } => {
    const type = naive(name);
    const q = quote(column(source, name).name);
    if (type === "DATE") {
      return { left: q, right: dateLiteral(formatWall(dayAtOrAfter(ns, zone)).slice(0, 10)) };
    }
    const right = `'${microInstant(ns)}'`;
    return type === "TIMESTAMP WITH TIME ZONE"
      ? { left: q, right: `CAST(${right}||'+00' AS timestamptz)` }
      : { left: q, right: `CAST(${right} AS timestamp)` };
  };
  const boundNs = (value: string) => {
    if (value.endsWith("Z")) return parseInstant(value);
    const midnight = parseInstant(value);
    if (!datesSplitAt(midnight, zone)) {
      refuse(`local times before ${value} repeat after it starts in ${zone}`);
    }
    return firstAtWall(midnight, zone);
  };
  const windowOn = (name: string | undefined): string[] => {
    if (name === undefined || bounds === undefined) return [];
    if (!(bounds.kind === "bounded" || bounds.end !== undefined)) return [];
    const out: string[] = [];
    if (bounds.kind === "bounded") {
      const { left, right } = atOrAfter(name, boundNs(bounds.start));
      out.push(`${left} >= ${right}`);
    }
    if (bounds.end !== undefined) {
      const { left, right } = atOrAfter(name, boundNs(bounds.end));
      out.push(`${left} < ${right}`);
    }
    return out;
  };

  const value = (name: string, v: string | number | boolean): string => {
    const { type } = column(source, name);
    if (typeof v === "string") {
      if (type !== "VARCHAR") refuse(`text value compared with ${type} column "${name}"`);
      return text(v);
    }
    if (typeof v === "boolean") {
      if (type !== "BOOLEAN") refuse(`boolean value compared with ${type} column "${name}"`);
      return v ? "TRUE" : "FALSE";
    }
    if (!EXACT(type)) refuse(`number compared with ${type} column "${name}"`);
    if (!Number.isInteger(v)) refuse(`non-integer number compared with column "${name}"`);
    return String(v);
  };
  const plain = (name: string): string => {
    const { name: actual, type } = column(source, name);
    if (TEMPORAL(type)) refuse(`a filter on time column "${actual}"`);
    if (type !== "VARCHAR" && type !== "BOOLEAN" && !EXACT(type)) {
      refuse(`a filter on ${type} column "${actual}"`);
    }
    return type === "VARCHAR" ? bytes(quote(actual)) : quote(actual);
  };
  const anyEqual = (name: string, values: (string | number | boolean)[]) =>
    `(${values.map((v) => `${plain(name)} = ${value(name, v)}`).join(" OR ")})`;
  const filterSql = (filter: Filter): string => {
    switch (filter.op) {
      case "is_null":
        return `${plain(filter.column)} IS NULL`;
      case "not_null":
        return `${plain(filter.column)} IS NOT NULL`;
      case "in":
        return anyEqual(filter.column, filter.values);
      case "not_in":
        return `(${plain(filter.column)} IS NULL OR NOT ${anyEqual(filter.column, filter.values)})`;
      case "eq":
        return `${plain(filter.column)} = ${value(filter.column, filter.value)}`;
      case "neq":
        return `${plain(filter.column)} IS DISTINCT FROM ${value(filter.column, filter.value)}`;
      default:
        return refuse(`a ${filter.op} filter`);
    }
  };

  const where: string[] = [];
  if (query.measures.some((m) => m.components.some((c) => c.anyOf !== undefined))) {
    refuse("a metric counts rows over several time columns");
  }
  where.push(...windowOn(query.window.column));
  where.push(...(query.where ?? []).map(filterSql));
  for (const param of query.params) {
    if (param.kind === "segment") {
      const on = segmentValues(param, context.bindings);
      for (const segment of param.segments) {
        if (!on.includes(segment.name)) continue;
        for (const filter of segment.filters) where.push(filterSql(filter));
      }
      continue;
    }
    if (param.kind !== "select") continue;
    if (param.geos !== undefined) refuse("a filter matches map regions");
    const values = selectValues(param, context.bindings);
    if (values.length > 0) where.push(anyEqual(param.column, values));
  }

  const components = query.measures.flatMap((m) => m.components);
  const measureSql = components.map((c) => {
    const filters = c.filters.map(filterSql);
    const clause = filters.length > 0 ? ` FILTER (WHERE ${filters.join(" AND ")})` : "";
    const aggregate = `${aggregateSql(source, c)}${clause}`;
    return `CAST(${c.aggregate === "sum" ? `coalesce(${aggregate}, 0)` : aggregate} AS text)`;
  });

  const taken = (alias: string) => source.columns.some((c) => c.name.toLowerCase() === alias);
  const free = (base: string) => {
    let alias = base;
    for (let n = 1; taken(alias); n++) alias = `${base}_${n}`;
    return quote(alias);
  };
  const dimRefs = query.dimensions.map((_, i) => free(`hm_d${i}`));
  const dims = query.dimensions.map((d, i) => {
    if (d.kind === "region") refuse("a region dimension maps values to regions");
    if (d.kind === "snapshot") refuse("a snapshot dimension");
    if (d.kind === "cohort") refuse("a cohort dimension reads each entity's first row");
    if (d.kind === "column") {
      const { name, type } = column(source, d.column);
      if (type === "DATE") return `, to_char(${quote(name)}, 'YYYY-MM-DD') AS ${dimRefs[i]}`;
      if (type !== "VARCHAR" && type !== "BOOLEAN" && !INTEGER.test(type)) {
        refuse(`a dimension on ${type} column "${name}"`);
      }
      return `, ${type === "VARCHAR" ? bytes(quote(name)) : `CAST(${quote(name)} AS text)`} AS ${dimRefs[i]}`;
    }
    const bucket = timeBucket(source, d.column, d.grain, extents[d.column], zone, naive);
    const when = (d.filters ?? []).map(filterSql);
    return `, ${when.length === 0 ? bucket : `CASE WHEN ${when.join(" AND ")} THEN ${bucket} END`} AS ${dimRefs[i]}`;
  });
  const grouped = dimRefs.length > 0;
  const select = [
    ...dimRefs,
    ...measureSql,
    ...(grouped ? [`CAST(GROUPING(${dimRefs.join(", ")}) AS text)`] : []),
  ];
  const relation = source.relation;
  return [
    `SELECT ${select.join(", ")}`,
    `FROM (SELECT *${dims.join("")} FROM ${relation}) AS "hm_rows"`,
    ...(where.length > 0 ? [`WHERE ${where.join(" AND ")}`] : []),
    ...(grouped
      ? [
          `GROUP BY GROUPING SETS (${query.groupingSets
            .map((set) => `(${set.map((i) => dimRefs[i]).join(", ")})`)
            .join(", ")})`,
        ]
      : []),
  ].join("\n");
}

function aggregateSql(source: SqlSource, c: MeasureComponent): string {
  if (c.aggregate === "sql") return refuse("a metric of type sql runs DuckDB SQL");
  if (c.aggregate === "count" && c.column === undefined) return "count(*)";
  if (c.column === undefined) return refuse(`component "${c.id}" has no column`);
  const { name, type } = column(source, c.column);
  const q = quote(name);
  switch (c.aggregate) {
    case "count":
      return `count(${q})`;
    case "count_distinct":
      if (type !== "VARCHAR" && type !== "BOOLEAN" && type !== "DATE" && !EXACT(type)) {
        refuse(`a distinct count of ${type} column "${name}"`);
      }
      return `count(DISTINCT ${type === "VARCHAR" ? bytes(q) : q})`;
    case "sum":
    case "min":
    case "max":
      if (!EXACT(type))
        refuse(`${c.aggregate} of ${type} column "${name}" is not exact in both engines`);
      return `${c.aggregate}(${q})`;
    default:
      return refuse(`${c.aggregate} is computed on the local copy`);
  }
}

function timeBucket(
  source: SqlSource,
  name: string,
  grain: ResolvedGrain,
  extent: ColumnExtent | undefined,
  zone: string,
  naive: (name: string) => string,
): string {
  const type = naive(name);
  if (type !== "DATE" && !isTimestamp(type)) refuse(`time column "${name}" has type ${type}`);
  if ("anchor" in grain && grain.unit === "week" && !WEEKDAYS.includes(grain.anchor)) {
    refuse("an unknown week anchor");
  }
  const localDate = (value: string) =>
    value.endsWith("Z")
      ? formatWall(toLocal(parseInstant(value), zone)).slice(0, 10)
      : value.slice(0, 10);
  if (extent?.first === undefined || extent.last === undefined) return "CAST(NULL AS text)";
  const last = bucketStart(localDate(extent.last), grain);
  const starts = timeBuckets(
    bucketStart(localDate(extent.first), grain),
    bucketEnd(last, grain),
    grain,
  );
  if (starts.length > 20_000) refuse("the column spans more than 20,000 buckets");
  const after = bucketEnd(last, grain);
  if (type !== "DATE" && !datesSplitAt(parseInstant(after), zone)) {
    refuse(`local times before ${after} repeat after it starts in ${zone}`);
  }
  const q = quote(column(source, name).name);
  const labels = `ARRAY[${starts.map((s) => `'${s}'`).join(", ")}]::text[]`;
  const thresholds =
    type === "DATE"
      ? `ARRAY[${starts.map(dateLiteral).join(", ")}]::date[]`
      : `ARRAY[${starts
          .map((s) => {
            const midnight = parseInstant(s);
            if (!datesSplitAt(midnight, zone)) {
              refuse(`local times before ${s} repeat after it starts in ${zone}`);
            }
            const ns = firstAtWall(midnight, zone);
            return type === "TIMESTAMP WITH TIME ZONE"
              ? `'${microInstant(ns)}+00'`
              : `'${microInstant(ns)}'`;
          })
          .join(", ")}]::${type === "TIMESTAMP WITH TIME ZONE" ? "timestamptz" : "timestamp"}[]`;
  return `(${labels})[width_bucket(${q}, ${thresholds})]`;
}
