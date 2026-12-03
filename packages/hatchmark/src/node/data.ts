import { constants } from "node:fs";
import { copyFile, link } from "node:fs/promises";
import path from "node:path";
import {
  type DuckDBConnection,
  DuckDBInstance,
  type DuckDBResultReader,
  DuckDBTimestampNanosecondsValue,
  DuckDBTimestampTZNanosecondsValue,
  DuckDBTimestampTZValue,
  DuckDBTimestampValue,
  DuckDBTypeId,
  type DuckDBValueConverter,
  type Json,
  JsonDuckDBValueConverter,
  StatementType,
} from "@duckdb/node-api";
import { quote } from "../compiler/index.js";
import type { ColumnValues } from "../query/index.js";
import {
  type FileSource,
  isDatabaseSource,
  isRemoteSource,
  normalizePath,
  type ProjectConfig,
} from "../spec/index.js";
import { DatabaseError, type DatabaseStore } from "./database.js";
import { type LoadedSource, loadSource, openScratch } from "./duckdb.js";
import { type StagedSources, stagedSources } from "./staged.js";
import { copyPath, literalGlob } from "./state.js";

export type ColumnKind = "time" | "number" | "boolean" | "text" | "other";
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ColumnSummary {
  name: string;
  type: string;
  kind: ColumnKind;
  nulls: number;
  distinct: number;
  min?: JsonValue;
  max?: JsonValue;
}

export interface SourceDescription {
  row_count: number;
  columns: ColumnSummary[];
  sample: { columns: string[]; rows: JsonValue[][] };
}

export interface QueryResultRows {
  columns: { name: string; type: string }[];
  rows: JsonValue[][];
  truncated: boolean;
}

export class SourceReadError extends Error {}

const UNAVAILABLE = "__hm_unavailable_";
export class QueryRejected extends Error {}
export class MissingSource extends Error {
  constructor(readonly source: string) {
    super(`source "${source}" has no data file`);
  }
}

export function columnKind(type: string): ColumnKind {
  if (/^(DATE|TIMESTAMP)/.test(type)) return "time";
  if (/^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|FLOAT|DOUBLE|REAL|DECIMAL)/.test(type)) return "number";
  if (type === "BOOLEAN") return "boolean";
  if (type === "VARCHAR") return "text";
  return "other";
}

const INTEGERS = new Set<DuckDBTypeId>([
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UHUGEINT,
]);

function toNumber(value: JsonValue, integer: boolean): JsonValue {
  if (typeof value !== "string") return value;
  const n = Number(value);
  if (integer) return Number.isSafeInteger(n) ? n : value;
  const written = value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
  return String(n) === written.replace(/^(-?)0+(?=\d)/, "$1") ? n : value;
}

// @duckdb/node-api writes TIMESTAMPTZ values in the host's offset, not the session time zone.
const utcJson: DuckDBValueConverter<Json> = (value, type, converter) => {
  if (value instanceof DuckDBTimestampTZValue) {
    return value.isFinite
      ? `${new DuckDBTimestampValue(value.micros).toString()}+00`
      : new DuckDBTimestampValue(value.micros).toString();
  }
  if (value instanceof DuckDBTimestampTZNanosecondsValue) {
    return value.isFinite
      ? `${new DuckDBTimestampNanosecondsValue(value.nanos).toString()}+00`
      : new DuckDBTimestampNanosecondsValue(value.nanos).toString();
  }
  return JsonDuckDBValueConverter(value, type, converter);
};

function jsonRows(reader: DuckDBResultReader, limit = Number.POSITIVE_INFINITY): JsonValue[][] {
  const types = reader.columnTypes();
  return (reader.convertRows(utcJson) as JsonValue[][]).slice(0, limit).map((row) =>
    row.map((value, i) => {
      const id = types[i]?.typeId;
      if (id === undefined) return value;
      if (INTEGERS.has(id)) return toNumber(value, true);
      if (id === DuckDBTypeId.DECIMAL) return toNumber(value, false);
      return value;
    }),
  );
}

/**
 * A read-only view of a project's file and database sources for exploring data: each source is
 * loaded once, with the reader options build uses, into a table named after the source; a database
 * source is read from its copy in the store. The session time zone is UTC.
 */
export async function openDataSession(options: {
  root: string;
  config: ProjectConfig;
  databases?: DatabaseStore;
  /** The copies that queries read local file sources from; copies of its own when absent. */
  staged?: StagedSources;
}) {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  await connection.run("SET TimeZone = 'UTC'");
  await connection.run("SET preserve_insertion_order = true");
  const state = options.databases?.state ?? path.join(options.root, ".hatchmark");
  const scratch = await openScratch({ config: options.config, state, sweep: state });
  const staged = options.staged ?? stagedSources(path.join(scratch.dir, "sources"));
  let linked = 0;
  const loaded = new Map<string, LoadedSource>();
  const resolved = new Map<string, Promise<{ file: string; source: FileSource }>>();
  const absolute = (file: string) => path.join(options.root, ...normalizePath(file).split("/"));
  const stage = async (file: string) => {
    await scratch.beat();
    const target = path.join(scratch.dir, `copy-${linked++}.parquet`);
    await link(file, target).catch(() => copyFile(file, target, constants.COPYFILE_FICLONE));
    return target;
  };
  const resolve = (name: string) => {
    const existing = resolved.get(name);
    if (existing) return existing;
    const source = options.config.sources[name];
    const resolving =
      isDatabaseSource(source) || isRemoteSource(source)
        ? options.databases === undefined
          ? Promise.reject(new SourceReadError(`database source "${name}" needs a database store`))
          : options.databases.copy(name, source).then(async (copy) => ({
              file: await stage(copyPath(options.root, state, copy.file)),
              source: {
                type: "parquet" as const,
                path: copy.file,
                ...(source.timezone ? { timezone: source.timezone } : {}),
              },
            }))
        : (async () => {
            const file = absolute((source as FileSource).path);
            return {
              file: await staged.copy(options.root, source as FileSource, file),
              source: source as FileSource,
            };
          })();
    resolved.set(name, resolving);
    return resolving;
  };

  const load = async (name: string): Promise<LoadedSource> => {
    const existing = loaded.get(name);
    if (existing) return existing;
    const { file, source } = await resolve(name);
    try {
      await scratch.beat();
      const table = await loadSource(connection, name, source, file, { copies: scratch.dir });
      loaded.set(name, table);
      return table;
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new SourceReadError((error as Error).message);
    }
  };

  return {
    async describe(name: string, sampleRows: number): Promise<SourceDescription> {
      const { relation, columns } = await load(name);
      const stats = columns.flatMap((c, i) => {
        const id = quote(c.name);
        const ranged = ["time", "number"].includes(columnKind(c.type));
        return [
          `count(${id}) AS "c${i}"`,
          `count(DISTINCT ${id}) AS "d${i}"`,
          ...(ranged ? [`min(${id}) AS "min${i}"`, `max(${id}) AS "max${i}"`] : []),
        ];
      });
      const reader = await connection.runAndReadAll(
        `SELECT count(*) AS "rows"${stats.map((s) => `, ${s}`).join("")} FROM ${relation}`,
      );
      const names = reader.columnNames();
      const [row = []] = jsonRows(reader);
      const at = (key: string): JsonValue => row[names.indexOf(key)] ?? null;
      const rowCount = Number(at("rows"));
      const sample = await connection.runAndReadAll(
        `SELECT * EXCLUDE ("__hm_ord") FROM ${relation} ORDER BY "__hm_ord" LIMIT ${Math.max(0, Math.floor(sampleRows))}`,
      );
      return {
        row_count: rowCount,
        columns: columns.map((c, i) => {
          const kind = columnKind(c.type);
          const ranged = kind === "time" || kind === "number";
          return {
            name: c.name,
            type: c.type,
            kind,
            nulls: rowCount - Number(at(`c${i}`)),
            distinct: Number(at(`d${i}`)),
            ...(ranged ? { min: at(`min${i}`), max: at(`max${i}`) } : {}),
          };
        }),
        sample: { columns: sample.columnNames(), rows: jsonRows(sample) },
      };
    },

    /**
     * Runs one SELECT over the file sources. File access is limited to the sources' files and the
     * session's scratch folder for copies of DuckDB and SQLite files, and every readable source is
     * registered as a view before the query binds, so a source named like a DuckDB catalog view
     * still reads the source. A missing or unreadable source is a view over a dropped table, so a
     * query that reads it fails to bind and gets the source's reason.
     */
    async query(
      sql: string,
      options: { sources: readonly string[]; missing: ReadonlySet<string>; limit: number },
    ): Promise<QueryResultRows & { sources: string[] }> {
      if (sql.replace(/[\s;]/g, "") === "") throw new QueryRejected("the query is empty");
      const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
      const folders = [
        ...new Set([scratch.dir, staged.dir].flatMap((dir) => [dir, literalGlob(dir)])),
      ];
      await connection.run(
        `SET allowed_directories = [${folders.map((dir) => text(`${dir}${path.sep}`)).join(", ")}]`,
      );
      await lock(connection);
      const parsed = JSON.parse(
        String(
          (
            await connection.runAndReadAll("SELECT json_serialize_sql($sql)", { sql })
          ).getRows()[0]?.[0],
        ),
      ) as { error: boolean; error_type?: string; error_message?: string; statements?: unknown[] };
      if (parsed.error) {
        if (parsed.error_type === "not implemented") {
          throw new QueryRejected("the query is not a SELECT statement");
        }
        throw new Error(parsed.error_message ?? "the query cannot be parsed");
      }
      const count = parsed.statements?.length ?? 0;
      if (count !== 1) throw new QueryRejected(`the query has ${count} statements`);
      const read: string[] = [];
      const unavailable = new Map<string, Error>();
      for (const name of options.sources) {
        if (options.missing.has(name)) {
          unavailable.set(name, new MissingSource(name));
        } else {
          try {
            const { relation } = await load(name);
            await connection.run(
              `CREATE TEMP VIEW ${quote(name)} AS SELECT * EXCLUDE ("__hm_ord") FROM ${relation} ORDER BY "__hm_ord"`,
            );
            read.push(name);
            continue;
          } catch (error) {
            unavailable.set(name, error as Error);
          }
        }
        const backing = quote(`${UNAVAILABLE}${name}`);
        await connection.run(`CREATE TEMP TABLE ${backing} (unavailable INTEGER)`);
        await connection.run(`CREATE TEMP VIEW ${quote(name)} AS SELECT * FROM ${backing}`);
        await connection.run(`DROP TABLE ${backing}`);
      }
      try {
        const prepared = await connection.prepare(sql);
        if (prepared.statementType !== StatementType.SELECT) {
          throw new QueryRejected("the query is not a SELECT statement");
        }
        const reader = await prepared.streamAndReadUntil(options.limit + 1);
        const types = reader.columnTypes();
        return {
          sources: read.sort(),
          columns: reader.columnNames().map((name, i) => ({ name, type: String(types[i]) })),
          rows: jsonRows(reader, options.limit),
          truncated: reader.currentRowCount > options.limit,
        };
      } catch (error) {
        if (error instanceof QueryRejected) throw error;
        const message = (error as Error).message;
        const table = /Table with name (\S+) does not exist/.exec(message)?.[1];
        const blocked = [...unavailable].find(([name]) => table === `${UNAVAILABLE}${name}`);
        if (blocked !== undefined) throw blocked[1];
        throw permission(error as Error);
      }
    },

    async close(): Promise<void> {
      connection.closeSync();
      instance.closeSync();
      await scratch.remove();
    },
  };
}

function permission(error: Error): Error {
  return error.message.startsWith("Permission Error")
    ? new QueryRejected("the query reads or writes files outside the project's sources")
    : error;
}

async function lock(connection: DuckDBConnection): Promise<void> {
  await connection.run("SET enable_external_access = false");
  await connection.run("SET lock_configuration = true");
}

export type DataSession = Awaited<ReturnType<typeof openDataSession>>;

/**
 * Reads columns' distinct non-null values over all rows of a source, as text, each column in its
 * values' order: the catalog's ColumnValues, kept apart from every metric's plan and window. A
 * session runs one query, so each call opens its own.
 */
export function columnValues(open: () => Promise<DataSession>): ColumnValues {
  return async (source, columns, limit) => {
    const parts = columns.map((column, i) => {
      const id = quote(column);
      return `SELECT ${i} AS k, CAST(c AS VARCHAR) AS v, row_number() OVER (ORDER BY c) AS n FROM (SELECT DISTINCT ${id} AS c FROM ${quote(source)} WHERE ${id} IS NOT NULL)`;
    });
    const session = await open();
    try {
      const result = await session.query(
        `SELECT k, v FROM (${parts.join(" UNION ALL ")}) WHERE n <= ${limit + 1} ORDER BY k, n`,
        { sources: [source], missing: new Set(), limit: columns.length * (limit + 1) },
      );
      const out: Record<string, { values: string[]; more: boolean }> = {};
      columns.forEach((column) => {
        out[column] = { values: [], more: false };
      });
      for (const [k, v] of result.rows) {
        const entry = out[columns[Number(k)] ?? ""];
        if (entry === undefined) continue;
        if (entry.values.length < limit) entry.values.push(String(v));
        else entry.more = true;
      }
      return out;
    } finally {
      await session.close();
    }
  };
}
