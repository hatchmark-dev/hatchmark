import { constants, rmSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BIGINT,
  BOOLEAN,
  DOUBLE,
  type DuckDBConnection,
  DuckDBDateValue,
  DuckDBDecimalValue,
  DuckDBInstance,
  type DuckDBType,
  type DuckDBValue,
  HUGEINT,
  INTEGER,
  StatementType,
  VARCHAR,
} from "@duckdb/node-api";
import { decimalNumber, decimalText, numberUnscaled } from "../compiler/decimal.js";
import {
  type BuiltQuery,
  type BuiltSql,
  batchQuerySql,
  type ColumnExtent,
  canonicalJson,
  column,
  columnsNeedingExtent,
  type ExecutionContext,
  fanGroups,
  fanGroupsQuerySql,
  fans,
  horizonSql,
  isFloat,
  isTimestamp,
  type MeasureComponent,
  type NonFinite,
  ORDINAL,
  type PlannedQuery,
  planTimeColumns,
  pushdownSql,
  type QueryResult,
  queryColumns,
  querySql,
  quote,
  readsRawSql,
  type SqlExecutor,
  type SqlSource,
  type SqlValue,
  sqlType,
  type TimeColumn,
} from "../compiler/index.js";
import {
  type DatabaseSource,
  type FileSource,
  type Filter,
  GLOB_CHARACTERS,
  isDatabaseSource,
  isFileSource,
  isRemoteSource,
  normalizePath,
  type ProjectConfig,
  planningSources,
  type TableSource,
} from "../spec/index.js";
import {
  createDatabaseStore,
  DatabaseError,
  type DatabaseSession,
  type DatabaseStore,
  type TextUse,
} from "./database.js";
import { openableSource } from "./inside.js";
import { installExtension, networkSettings } from "./network.js";
import { ownScratch, removeAbandonedScratch, type Scratch } from "./scratch.js";
import { type StagedSources, stagedSources } from "./staged.js";
import { copyPath, literalGlob } from "./state.js";

// @duckdb/node-api decodes every string value with one shared TextDecoder, whose default strips a
// leading byte-order mark, so "\uFEFFTexas" would come back as "Texas".
createRequire(import.meta.url)("@duckdb/node-api/lib/vectors/dataAccessors.js").textDecoder =
  new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The DuckDB executor (build mode): runs planned queries over the project's CSV, Parquet and JSON
 * files with DuckDB, in process.
 *
 * Reading files. Every reader option that DuckDB would otherwise sniff is set from the source
 * config: CSV uses the source's delimiter (default ","), header (default true), '"' as quote and
 * escape, and sample_size = -1, so column types are inferred from every row rather than the first
 * 20,480 (a late "N/A" cannot fail a column typed from the head). JSON reads format "array" or
 * "newline_delimited" as configured, records = true, sample_size = -1. Parquet carries its own
 * schema. Every source, Parquet included, is loaded once per executor into a temporary table (see
 * loadSource), so every query of a build reads the same rows in the same order.
 *
 * SQL. Every query is compiled from the PlannedQuery alone, by querySql in the portable core. Identifiers are double-quoted with
 * quotes doubled; every value (paths, filter values, window dates, the time zone, the bucket grain)
 * is a bound parameter. Only raw "sql" metrics are inlined, as the metric author wrote them.
 *
 * Time. The session time zone is UTC, so results never depend on the machine. A row's local time
 * is its time column in the project time zone: TIMESTAMP WITH TIME ZONE values are converted,
 * TIMESTAMP values without an offset are read as UTC and converted, DATE values are calendar dates
 * as they are. Windows compare the local time with the window's dates (start inclusive, end
 * exclusive); buckets truncate it, at the grain's anchor.
 *
 * Filters. A value compared with a DATE or timestamp column must be strict ISO 8601 (parseTemporal;
 * check reports HM3009 for the metric's time column). A day (YYYY-MM-DD) compares the row's local
 * calendar date, so eq is the whole day and between "2026-01-01" and "2026-01-31" covers all of
 * January 31. A date-time with Z or an offset is that exact instant; without one it is wall-clock
 * time in the project time zone. Either way the value is normalized here and bound as a
 * parameter, and the comparison is between instants, so DuckDB never guesses a cast. neq keeps
 * rows whose column is null (IS DISTINCT FROM) and not_in keeps them too, because "not West"
 * includes rows whose region is unknown; eq, in, gt, gte, lt, lte and between never match null.
 *
 * Numbers. Integer and DECIMAL inputs aggregate exactly in DuckDB (HUGEINT, DECIMAL(38)) and are
 * converted to a JavaScript number once. FLOAT and DOUBLE inputs sum with fsum (Kahan-Babuska
 * compensated summation) ordered by the source table's own row ordinal, __hm_ord (file paths in
 * UTF-8 byte order, then the row's place in its file; see loadSource), so every run adds the same
 * values in the same order whatever the thread count; avg = that sum / count. The ordinal never
 * comes from a source column: names starting with __hm_ are reserved (HM2017). Every floating
 * result is then rounded to 15 significant digits, and nothing is truncated to a fixed number of
 * decimals. Accuracy is promised for values within ±1e15: a summed float column whose largest
 * finite magnitude is above that is reported in QueryResult.imprecise, and a displayed float sum
 * or average that reaches ±1e13, where 15 significant digits no longer hold cents, in
 * QueryResult.large, computed in SQL over every result row (both HM4004; NaN and ±Infinity are
 * left out). A SQL metric whose result is floating-point joins QueryResult.large on the same
 * ±1e13 rule, read from its result rows; integer and DECIMAL results are not checked. Raw SQL metrics cannot be rewritten, so their queries run on one thread. A sum of no values is 0; a
 * non-finite result (a SQL metric dividing by zero) is null, an undefined value. Dimension values:
 * DECIMAL as numbers, integers as numbers when they are safe integers and as decimal strings
 * otherwise, dates as YYYY-MM-DD, timestamps as local "YYYY-MM-DD HH:MM:SS" text, other types as
 * text.
 *
 * Plans and config. Each query carries its source's file and reader options (PlannedQuery.input),
 * so they are part of its id and of the plan hash. The executor refuses a query whose input
 * differs from config's source of the same name: the plan was made for another hatchmark.yaml.
 */
/** The columns a query groups by, counts distinct values of, or filters, with the filters. */
export function textUse(query: PlannedQuery): TextUse {
  const grouped: string[] = [];
  const filters: Filter[] = [];
  for (const d of query.dimensions) {
    if (d.kind === "column") grouped.push(d.column);
    if (d.kind === "cohort") grouped.push(d.entity);
    if (d.kind === "time") filters.push(...(d.filters ?? []));
  }
  for (const c of query.measures.flatMap((m) => m.components)) {
    if (c.aggregate === "count_distinct" && c.column !== undefined) grouped.push(c.column);
    filters.push(...c.filters, ...(c.anyOf ?? []).flatMap((s) => s.filters));
  }
  for (const p of query.params) {
    if (p.kind === "select" && p.default.length > 0) {
      filters.push({ column: p.column, op: "in", values: p.default });
    }
    if (p.kind === "segment") filters.push(...p.segments.flatMap((s) => s.filters));
  }
  const selected = query.params.flatMap((p) => (p.kind === "select" ? [p.column] : []));
  return { grouped, filters, selected, sql: readsRawSql(query) };
}

export async function createDuckDbExecutor(options: {
  root: string;
  config: ProjectConfig;
  /** DuckDB worker threads; DuckDB's default (the machine's cores) when absent. */
  threads?: number;
  /**
   * Where database sources' rows come from, shared with a build cache; a store of its own over
   * process.env when absent.
   */
  databases?: DatabaseStore;
  /**
   * The directory that holds database copies in place of root's .hatchmark: the database store's
   * when the store belongs to root, else root's .hatchmark.
   */
  state?: string;
  /** root is a snapshot of the data files that the build makes, and copies into after this starts. */
  snapshot?: boolean;
  /**
   * The copies that SQL reads local file sources from, kept across executors by a long-lived
   * owner; copies of this executor's own inside its scratch when absent. Unused with snapshot.
   */
  staged?: StagedSources;
}): Promise<SqlExecutor & { close(): Promise<void> }> {
  const ownStore =
    options.databases === undefined &&
    Object.values(options.config.sources).some((s) => isDatabaseSource(s) || isRemoteSource(s))
      ? createDatabaseStore({ root: options.root, env: process.env })
      : undefined;
  const databases = options.databases ?? ownStore;
  const state =
    options.state ??
    (databases?.root === options.root ? databases.state : undefined) ??
    path.join(options.root, ".hatchmark");
  const spills: string[] = [];
  const own = await openScratch({
    config: options.config,
    state,
    sweep: databases?.state ?? state,
    dirs: spills,
  });
  const scratch = own.dir;
  const beat = own.beat;
  const spill = path.join(scratch, "spill");
  spills.push(spill);
  await beat();
  const instance = await DuckDBInstance.create(":memory:", {
    ...CONFINED,
    temp_directory: spill,
  });
  const connection = await instance.connect();
  await connection.run("SET TimeZone = 'UTC'");
  await connection.run("SET preserve_insertion_order = true");
  if (options.threads !== undefined) {
    await connection.run(`SET threads = ${Math.max(1, Math.floor(options.threads))}`);
  }
  const sourceFile = (source: FileSource) =>
    path.join(options.root, ...normalizePath(source.path).split("/"));
  const localCopies = options.snapshot
    ? undefined
    : (options.staged ?? stagedSources(path.join(scratch, "sources")));
  const owned = options.snapshot
    ? [scratch, options.root]
    : [scratch, ...(options.staged === undefined ? [] : [options.staged.dir])];
  const access: Access = {
    paths: [],
    directories: [...new Set(owned.flatMap((dir) => [dir, literalGlob(dir)]))],
  };
  const refused: { paths: string[]; error: unknown }[] = [];
  for (const source of Object.values(options.config.sources)) {
    if (!isFileSource(source) || isRemoteSource(source)) continue;
    const paths = await sourcePaths(connection, source, sourceFile(source));
    const error = await openableSource(options.root, source, sourceFile(source)).then(
      () => undefined,
      (refusal: unknown) => refusal,
    );
    if (error !== undefined) refused.push({ paths, error });
    else if (options.snapshot) access.paths.push(...paths);
  }
  let staged = 0;
  const stage = async (file: string) => {
    await beat();
    const target = path.join(scratch, `copy-${staged++}.parquet`);
    await link(file, target).catch(() => copyFile(file, target, constants.COPYFILE_FICLONE));
    return target;
  };
  await confine(connection, access);
  const sources = new Map<string, Promise<LoadedSource>>();
  const copied = new Map<string, string[]>();
  const covered = (query: PlannedQuery) => {
    for (const [source, needed] of Object.entries(queryColumns([query]))) {
      const held = copied.get(source);
      if (held === undefined) continue;
      const have = new Set(held.map((c) => c.toLowerCase()));
      const missing =
        needed === null ? ["(raw SQL)"] : needed.filter((c) => !have.has(c.toLowerCase()));
      if (missing.length === 0) continue;
      throw new DatabaseError(
        "HM2015",
        `a query reads ${missing.map((c) => `"${c}"`).join(", ")} of database source "${source}", which its window copy left out`,
        "set read: copy on the source to copy every column",
      );
    }
  };

  const loadInto = (into: DuckDBConnection, name: string): Promise<LoadedSource> => {
    const source = options.config.sources[name];
    if (source === undefined) return Promise.reject(new Error(`unknown source "${name}"`));
    if (source.type === "lookup") {
      return Promise.reject(new Error(`lookup source "${name}" is not evaluated yet`));
    }
    return isDatabaseSource(source) || isRemoteSource(source)
      ? (databases as DatabaseStore).copy(name, source).then(async (copy) => {
          if (copy.copied !== undefined) copied.set(name, copy.copied);
          return loadSource(
            into,
            name,
            {
              type: "parquet",
              path: copy.file,
              ...(source.timezone ? { timezone: source.timezone } : {}),
            },
            await stage(copyPath(options.root, state, copy.file)),
          );
        })
      : beat()
          .then(() =>
            localCopies === undefined
              ? openableSource(options.root, source, sourceFile(source)).then(() =>
                  sourceFile(source),
                )
              : localCopies.copy(options.root, source, sourceFile(source)),
          )
          .then((file) => loadSource(into, name, source, file, { copies: scratch }));
  };
  const load = (name: string): Promise<LoadedSource> => {
    const existing = sources.get(name);
    if (existing) return existing;
    const loading = loadInto(connection, name);
    sources.set(name, loading);
    return loading;
  };
  const poisons: { source: string; column: string }[] = [];
  const isolated = new Map<string, Promise<Isolated>>();
  const isolate = (names: string[]): Promise<Isolated> => {
    const key = names.join("\n");
    const existing = isolated.get(key);
    if (existing) return existing;
    const spillApart = path.join(scratch, `spill-${isolated.size}`);
    spills.push(spillApart);
    const opening = (async function openIsolated() {
      await beat();
      const own = await DuckDBInstance.create(":memory:", {
        ...CONFINED,
        temp_directory: spillApart,
      });
      let into: DuckDBConnection | undefined;
      try {
        into = await own.connect();
        await into.run("SET TimeZone = 'UTC'");
        await into.run("SET preserve_insertion_order = true");
        if (options.threads !== undefined) {
          await into.run(`SET threads = ${Math.max(1, Math.floor(options.threads))}`);
        }
        await confine(into, access);
        const loaded: Record<string, LoadedSource> = {};
        for (const name of names) {
          const source = await loadInto(into, name);
          loaded[name] = source;
          const configured = options.config.sources[name];
          if (!isDatabaseSource(configured)) continue;
          const chars = new Set(
            (await (databases as DatabaseStore).chars(name, configured)).map((c) =>
              c.toLowerCase(),
            ),
          );
          if (chars.size === 0) continue;
          const described = (
            await into.runAndReadAll(`DESCRIBE SELECT * FROM ${source.relation}`)
          ).getRows();
          const base = quote(`__hm_base_${name}`);
          await into.run(`ALTER TABLE ${source.relation} RENAME TO ${base}`);
          const select = described.map(([column, type]) => {
            if (!chars.has(String(column).toLowerCase())) return quote(String(column));
            poisons.push({ source: name, column: String(column) });
            return `CAST(error('__hm_char_${poisons.length - 1}') AS ${String(type)}) AS ${quote(String(column))}`;
          });
          for (const column of described.map(([column]) => String(column))) {
            if (chars.has(column.toLowerCase())) {
              await into.run(`ALTER TABLE ${base} DROP COLUMN ${quote(column)}`);
            }
          }
          await into.run(
            `CREATE TEMP VIEW ${source.relation} AS SELECT ${select.join(", ")} FROM ${base}`,
          );
        }
        await into.run("SET disabled_filesystems = 'LocalFileSystem'");
        return { instance: own, connection: into, loaded };
      } catch (error) {
        into?.closeSync();
        own.closeSync();
        throw error;
      }
    })();
    isolated.set(key, opening);
    return opening;
  };

  const current = (name: string, input: TableSource): Promise<LoadedSource> => {
    const configured = planningSources(options.config.sources)[name];
    if (configured === undefined || canonicalJson(configured) !== canonicalJson(input)) {
      return Promise.reject(
        new Error(
          `source "${name}" in this plan differs from hatchmark.yaml; plan the dashboard again`,
        ),
      );
    }
    return load(name);
  };

  const shaped = (
    query: PlannedQuery,
    source: LoadedSource,
    loaded: Record<string, LoadedSource>,
  ): LoadedSource => {
    const typed = source.empty ? typedEmpty(source, query, loaded) : source;
    return query.tables === undefined
      ? typed
      : { ...typed, tables: typedKeyTables(typed, query, loaded) };
  };
  const planned = async (query: PlannedQuery): Promise<Plan> => {
    await beat();
    const source = await current(query.source, query.input);
    const loaded: Record<string, LoadedSource> = {};
    for (const [name, input] of Object.entries(query.tables ?? {})) {
      loaded[name] = await current(name, input);
    }
    const use = textUse(query);
    const configured = options.config.sources[query.source];
    const poisoned =
      use.sql &&
      isDatabaseSource(configured) &&
      configured.type === "postgres" &&
      (await (databases as DatabaseStore).chars(query.source, configured)).length > 0;
    if (isDatabaseSource(configured)) {
      await (databases as DatabaseStore).verify(
        query.source,
        configured,
        poisoned ? { ...use, sql: false } : use,
      );
    }
    for (const f of use.filters) {
      if (f.op !== "in_table" && f.op !== "not_in_table") continue;
      const keys = options.config.sources[f.table];
      if (!isDatabaseSource(keys)) continue;
      await (databases as DatabaseStore).verify(f.table, keys, {
        grouped: [],
        filters: [{ ...f, column: f.key }],
        selected: [],
        sql: false,
      });
    }
    covered(query);
    if (!poisoned) return { on: connection, source: shaped(query, source, loaded) };
    const apart = await isolate([query.source, ...Object.keys(query.tables ?? {})]).catch(
      () => undefined,
    );
    if (apart === undefined) {
      await (databases as DatabaseStore).verify(query.source, configured, use);
      throw new Error('a sql metric could not be read apart from its source\'s "char" columns');
    }
    const { [query.source]: own, ...tables } = apart.loaded;
    return { on: apart.connection, source: shaped(query, own as LoadedSource, tables), poisoned };
  };
  const guarded = async <T>(
    plan: Plan,
    work: (on: DuckDBConnection, source: LoadedSource) => Promise<T>,
  ): Promise<T> => {
    try {
      return await work(plan.on, plan.source);
    } catch (error) {
      const text = String((error as Error).message);
      if (OUTSIDE_SOURCES.test(text)) {
        const file = /Cannot access file "([^"]*)"/.exec(text)?.[1];
        const denied =
          file === undefined
            ? undefined
            : refused.find(({ paths }) => paths.includes(path.resolve(file)));
        if (denied !== undefined) throw denied.error;
        throw new DatabaseError(
          "HM2015",
          `a query on source "${plan.source.name}" reads a file, URL or database that is not one of the project's sources: ${text}`,
          "a sql metric reads only the project's sources; add the file or database to sources in hatchmark.yaml and read it there",
        );
      }
      const hit = /__hm_char_(\d+)/.exec(String((error as Error).message));
      const poison = plan.poisoned && hit !== null ? poisons[Number(hit[1])] : undefined;
      const configured = poison === undefined ? undefined : options.config.sources[poison.source];
      if (poison !== undefined && isDatabaseSource(configured)) {
        await (databases as DatabaseStore).verify(poison.source, configured, {
          grouped: [poison.column],
          filters: [],
          selected: [],
          sql: false,
        });
      }
      throw error;
    }
  };

  const pushable = (name: string) => {
    const source = options.config.sources[name];
    return isDatabaseSource(source) && source.type === "postgres" && source.read === "aggregate"
      ? source
      : undefined;
  };
  const targets = new Map<string, Promise<PushTarget>>();
  const target = (name: string, source: DatabaseSource): Promise<PushTarget> => {
    const existing = targets.get(name);
    if (existing !== undefined) return existing;
    const opening = (async () => {
      const store = databases as DatabaseStore;
      const [schema, session] = await Promise.all([
        store.describe(name, source),
        store.session(name, source),
      ]);
      const table = quote(`__hm_empty_${name}`);
      await connection.run(
        `CREATE TEMP TABLE ${table} (${schema.columns.map((c) => `${quote(c.name)} ${c.type}`).join(", ")})`,
      );
      const zone = source.timezone !== undefined ? { timezone: source.timezone } : {};
      return {
        local: {
          name,
          relation: table,
          columns: schema.columns,
          ...zone,
          magnitudes: new Map(),
          empty: false,
        },
        remote: { name, relation: session.relation, columns: schema.columns, ...zone },
        session,
        extents: new Map(),
      };
    })();
    targets.set(name, opening);
    return opening;
  };
  const push = async (
    query: PlannedQuery,
    context: ExecutionContext,
  ): Promise<{ reason: string } | { text: string } | undefined> => {
    const configured = pushable(query.source);
    if (configured === undefined) return undefined;
    const pushing = await target(query.source, configured);
    const extents: Record<string, ColumnExtent> = {};
    const read = new Set([
      ...columnsNeedingExtent(query),
      ...(query.window.column !== undefined ? [query.window.column] : []),
      ...query.dimensions.flatMap((d) => (d.kind === "column" ? [d.column] : [])),
    ]);
    for (const name of read) {
      const extent = await extentOf(pushing, name).catch(() => null);
      if (extent === null)
        return { reason: `PostgreSQL could not read the range of column "${name}"` };
      if (extent?.infinite) return { reason: `column "${name}" holds infinite values` };
      if (extent === undefined) continue;
      const { infinite: _infinite, ...bounds } = extent;
      extents[name] = bounds;
    }
    const pushed = pushdownSql(pushing.remote, query, context, extents);
    if ("reason" in pushed) return pushed;
    (databases as DatabaseStore).checkChars(query.source, configured, textUse(query));
    return { text: pushed.text };
  };
  const pushedResult = async (query: PlannedQuery, context: ExecutionContext, text: string) => {
    const pushing = await target(query.source, pushable(query.source) as DatabaseSource);
    const built = querySql(pushing.local, query, context);
    const { values, types } = boundParams(built.params);
    const described = await connection.runAndReadAll(`DESCRIBE ${built.text}`, values, types);
    const columns = described.getRows().map((row) => String(row[1]));
    const width =
      query.dimensions.length +
      query.measures.reduce((n, m) => n + m.components.length, 0) +
      (query.dimensions.length > 0 ? 1 : 0);
    if (columns.length !== width) return undefined;
    const { rows, types: read } = await pushing.session.query(
      `SELECT ${columns.map((type, i) => `CAST(#${i + 1} AS ${type})`).join(", ")} FROM postgres_query('hm_db', ${sqlText(text)})`,
    );
    return resultOf(query, built, read, rows, []);
  };
  const run = async (query: PlannedQuery, context: ExecutionContext) => {
    const pushed = await push(query, context);
    if (pushed !== undefined && "text" in pushed) {
      const result = await pushedResult(query, context, pushed.text).catch(() => undefined);
      if (result !== undefined) return result;
    }
    const plan = await planned(query);
    return guarded(plan, (on, source) => execute(on, source, query, context));
  };

  return {
    async execute(query, context) {
      return run(query, context);
    },
    async executeMany(query, contexts) {
      if (contexts.length === 0) return [];
      if (pushable(query.source) !== undefined) {
        const out: QueryResult[] = [];
        for (const context of contexts) out.push(await run(query, context));
        return out;
      }
      const plan = await planned(query);
      return guarded(plan, (on, source) => executeMany(on, source, query, contexts));
    },
    async sql(query, context): Promise<BuiltSql> {
      const pushed = await push(query, context);
      if (pushed !== undefined && "text" in pushed) {
        return { text: `-- runs in PostgreSQL\n${pushed.text}`, params: {} };
      }
      const plan = await planned(query);
      if (plan.poisoned) {
        await guarded(plan, (on, source) => execute(on, source, query, context));
      }
      const { text, params } = querySql(plan.source, query, context);
      return pushed === undefined
        ? { text, params }
        : { text: `-- runs on the local copy: ${pushed.reason}\n${text}`, params };
    },
    async horizon({ source, column }: TimeColumn) {
      const configured = pushable(source);
      if (configured !== undefined) {
        const latest = await pushedHorizon(await target(source, configured), column).catch(
          () => undefined,
        );
        if (latest !== undefined) return latest;
      }
      const loaded = await load(source);
      await beat();
      const { text, params, date, naive } = horizonSql(loaded, column);
      const { values, types } = boundParams(params);
      const value = (await connection.runAndReadAll(text, values, types)).getRows()[0]?.[0];
      return { ...(typeof value === "string" ? { latest: value } : {}), date, naive };
    },
    async close() {
      own.stop();
      for (const opening of targets.values()) {
        await (await opening.catch(() => undefined))?.session.close();
      }
      for (const opening of isolated.values()) {
        const open = await opening?.catch(() => undefined);
        open?.connection.closeSync();
        open?.instance.closeSync();
      }
      connection.closeSync();
      instance.closeSync();
      await own.remove();
      await ownStore?.close();
    },
  };
}

interface PushTarget {
  local: LoadedSource;
  remote: SqlSource;
  session: DatabaseSession;
  extents: Map<string, Promise<(ColumnExtent & { infinite: boolean }) | undefined>>;
}

// postgres_query takes no parameters, so the extent query is rendered with quoted identifiers only.
function extentOf(
  target: PushTarget,
  name: string,
): Promise<(ColumnExtent & { infinite: boolean }) | undefined> {
  const existing = target.extents.get(name);
  if (existing !== undefined) return existing;
  const finding = (async () => {
    const { name: actual, type } = column(target.remote, name);
    if (type !== "DATE" && !isTimestamp(type)) return undefined;
    const q = quote(actual);
    const format = (value: string) =>
      type === "DATE"
        ? `to_char(${value}, 'YYYY-MM-DD')`
        : type === "TIMESTAMP WITH TIME ZONE"
          ? `to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
          : `to_char(${value}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
    const finite = `FILTER (WHERE isfinite(${q}))`;
    const text = `SELECT ${format(`min(${q}) ${finite}`)}, ${format(`max(${q}) ${finite}`)}, coalesce(bool_or(NOT isfinite(${q})), false) FROM ${target.remote.relation}`;
    const { rows } = await target.session.query(
      `SELECT * FROM postgres_query('hm_db', ${sqlText(text)})`,
    );
    const [first, last, infinite] = rows[0] ?? [];
    return {
      ...(typeof first === "string" ? { first } : {}),
      ...(typeof last === "string" ? { last } : {}),
      infinite: infinite === true,
    };
  })();
  target.extents.set(name, finding);
  return finding;
}

async function pushedHorizon(
  target: PushTarget,
  name: string,
): Promise<{ latest?: string; date: boolean; naive: boolean } | undefined> {
  const { name: actual, type } = column(target.remote, name);
  const zoned = type === "TIMESTAMP WITH TIME ZONE";
  const naive = isTimestamp(type) && !zoned;
  if (type !== "DATE" && !isTimestamp(type)) return undefined;
  if (type === "TIMESTAMP_NS" || (naive && (target.remote.timezone ?? "UTC") !== "UTC"))
    return undefined;
  const q = quote(actual);
  const latest =
    type === "DATE"
      ? "to_char(max(" + q + "), 'YYYY-MM-DD')"
      : "to_char(max(" +
        q +
        ")" +
        (zoned ? " AT TIME ZONE 'UTC'" : "") +
        ", 'YYYY-MM-DD\"T\"HH24:MI:SS.US')";
  const text =
    "SELECT " +
    latest +
    ", coalesce(bool_and(isfinite(" +
    q +
    ")), true) FROM " +
    target.remote.relation;
  const { rows } = await target.session.query(
    `SELECT * FROM postgres_query('hm_db', ${sqlText(text)})`,
  );
  const [value, finite] = rows[0] ?? [];
  if (finite !== true) return undefined;
  return { ...(typeof value === "string" ? { latest: value } : {}), date: type === "DATE", naive };
}

/**
 * The column types of a file source as DuckDB reads it, for ProjectHost.columnTypes; undefined when
 * the file cannot be read, or when a CSV or JSON source has no rows, since its types are then
 * inferred from no values.
 */
export async function describeColumnTypes(
  file: string,
  source: FileSource,
): Promise<{ name: string; type: string }[] | undefined> {
  const read = await readColumnTypes(file, source);
  return read === undefined || read.inferredFromNothing ? undefined : read.columns;
}

async function readColumnTypes(
  file: string,
  source: FileSource,
): Promise<
  { columns: { name: string; type: string }[]; inferredFromNothing: boolean } | undefined
> {
  const reader = await openReader(source, file).catch((error: unknown) => {
    throw fileDatabaseError("", source, error);
  });
  try {
    const { sql, values } = await fileRelation(reader.connection, "", source, file);
    if (source.type === "duckdb") {
      await reader.connection.run(`SELECT count(*) FROM (SELECT * FROM ${sql} LIMIT 1)`);
    }
    const described = await reader.connection.runAndReadAll(
      `DESCRIBE SELECT * FROM ${sql}`,
      values,
    );
    const columns = described
      .getRows()
      .map((row) => ({ name: String(row[0]), type: String(row[1]) }));
    if (source.type !== "csv" && source.type !== "json")
      return { columns, inferredFromNothing: false };
    const sample = await reader.connection.runAndReadAll(`SELECT 1 FROM ${sql} LIMIT 1`, values);
    return { columns, inferredFromNothing: sample.getRows().length === 0 };
  } catch (error) {
    const coded = fileDatabaseError("", source, error);
    if ((coded as { code?: unknown }).code !== undefined) throw coded;
    return undefined;
  } finally {
    await reader.close();
  }
}

/**
 * The distinct non-null values of a column of a file source as text, for ProjectHost.regionValues;
 * undefined when the file cannot be read or the column has more than limit values.
 */
export async function distinctColumnValues(
  file: string,
  source: FileSource,
  column: string,
  limit: number,
): Promise<string[] | undefined> {
  const reader = await openReader(source, file).catch(() => undefined);
  if (reader === undefined) return undefined;
  try {
    const { sql, values } = await fileRelation(reader.connection, "", source, file);
    const name = `"${column.replaceAll('"', '""')}"`;
    const read = await reader.connection.runAndReadAll(
      `SELECT DISTINCT CAST(${name} AS VARCHAR) FROM ${sql} WHERE ${name} IS NOT NULL LIMIT ${limit + 1}`,
      values,
    );
    const rows = read.getRows().map((row) => String(row[0]));
    return rows.length > limit ? undefined : rows;
  } catch {
    return undefined;
  } finally {
    await reader.close();
  }
}

/**
 * The column names of a file source as DuckDB reads it, for ProjectHost.columns; undefined when the
 * file cannot be read.
 */
export async function describeColumns(
  file: string,
  source: FileSource,
): Promise<string[] | undefined> {
  return (await readColumnTypes(file, source))?.columns.map((c) => c.name);
}

const TYPES = { VARCHAR, BOOLEAN, INTEGER, BIGINT, HUGEINT, DOUBLE };

// DuckDB binds HUGEINT parameters only from bigint.
export function boundParams(params: Record<string, SqlValue>): {
  values: Record<string, DuckDBValue>;
  types: Record<string, DuckDBType>;
} {
  const values: Record<string, DuckDBValue> = {};
  const types: Record<string, DuckDBType> = {};
  for (const [name, value] of Object.entries(params)) {
    const type = sqlType(value);
    values[name] = type === "BIGINT" || type === "HUGEINT" ? BigInt(value as number) : value;
    types[name] = TYPES[type];
  }
  return { values, types };
}

export interface LoadedSource extends SqlSource {
  magnitudes: Map<string, Promise<number | null>>;
  empty: boolean;
}

const NUMERIC_AGGREGATES = new Set<MeasureComponent["aggregate"]>([
  "sum",
  "avg",
  "min",
  "max",
  "median",
]);

/**
 * The filters of a query that compare one of its columns with another source's key column.
 */
function keyFilters(query: PlannedQuery): Extract<Filter, { op: "in_table" | "not_in_table" }>[] {
  const components = query.measures.flatMap((m) => m.components);
  return [
    ...components.flatMap((c) => [...c.filters, ...(c.anyOf ?? []).flatMap((s) => s.filters)]),
    ...query.params.flatMap((p) =>
      p.kind === "segment" ? p.segments.flatMap((s) => s.filters) : [],
    ),
  ].flatMap((f) => (f.op === "in_table" || f.op === "not_in_table" ? [f] : []));
}

const isTime = (type: string) => type === "DATE" || isTimestamp(type);

/**
 * A CSV or JSON source with no rows, such as a header-only CSV, as one query reads it. A reader
 * infers VARCHAR for a column with no values, so a column the query compares with a populated
 * source's key takes the key's type, a time column the query reads becomes DATE unless that key already made
 * it a date or timestamp, and the other columns it aggregates as numbers become BIGINT.
 */
function typedEmpty(
  source: LoadedSource,
  query: PlannedQuery,
  tables: Readonly<Record<string, LoadedSource>>,
): LoadedSource {
  const wanted = new Map<string, string>();
  for (const c of query.measures.flatMap((m) => m.components)) {
    if (c.column !== undefined && NUMERIC_AGGREGATES.has(c.aggregate)) {
      wanted.set(column(source, c.column).name, "BIGINT");
    }
  }
  for (const f of keyFilters(query)) {
    const table = tables[f.table];
    if (table !== undefined && !table.empty) {
      wanted.set(column(source, f.column).name, column(table, f.key).type);
    }
  }
  for (const c of planTimeColumns({ queries: [query] })) {
    if (c.source !== query.source) continue;
    const name = column(source, c.column).name;
    if (!isTime(wanted.get(name) ?? "")) wanted.set(name, "DATE");
  }
  return cast(source, wanted);
}

/**
 * The key tables of a query with each key column of an empty CSV or JSON key table read as the type
 * of the column it is compared with.
 */
function typedKeyTables(
  source: SqlSource,
  query: PlannedQuery,
  tables: Readonly<Record<string, LoadedSource>>,
): Record<string, SqlSource> {
  const wanted = new Map<string, Map<string, string>>();
  for (const f of keyFilters(query)) {
    const table = tables[f.table];
    if (table === undefined || !table.empty) continue;
    const keys = wanted.get(f.table) ?? new Map<string, string>();
    keys.set(column(table, f.key).name, column(source, f.column).type);
    wanted.set(f.table, keys);
  }
  return Object.fromEntries(
    Object.entries(tables).map(([name, table]) => {
      const keys = wanted.get(name);
      return [name, keys === undefined ? table : cast(table, keys)];
    }),
  );
}

function cast<T extends SqlSource>(source: T, wanted: ReadonlyMap<string, string>): T {
  const retyped = source.columns.flatMap((c) => {
    const type = wanted.get(c.name);
    return type !== undefined && type !== "VARCHAR" && c.type === "VARCHAR" ? [{ ...c, type }] : [];
  });
  if (retyped.length === 0) return source;
  const types = new Map(retyped.map((c) => [c.name, c.type]));
  return {
    ...source,
    relation: `(SELECT * REPLACE (${retyped.map((c) => `CAST(${quote(c.name)} AS ${c.type}) AS ${quote(c.name)}`).join(", ")}) FROM ${source.relation})`,
    columns: source.columns.map((c) => ({ ...c, type: types.get(c.name) ?? c.type })),
  };
}

function readerSql(
  source: FileSource,
  files: string[],
  withFile: boolean,
  catalog = DUCKDB_CATALOG,
): { sql: string; values: Record<string, DuckDBValue> } {
  if (source.type === "duckdb" || source.type === "sqlite") {
    const relation = [catalog, ...source.table.split(".")].map(quote).join(".");
    return withFile
      ? {
          sql: `(SELECT *, $hm_f0 AS "__hm_file" FROM ${relation})`,
          values: { hm_f0: files[0] ?? "" },
        }
      : { sql: relation, values: {} };
  }
  const list = `[${files.map((_, i) => `$hm_f${i}`).join(", ")}]`;
  const values: Record<string, DuckDBValue> = Object.fromEntries(
    files.map((file, i) => [`hm_f${i}`, literalGlob(file)]),
  );
  const file = `, hive_partitioning = false${withFile ? ", filename = '__hm_file'" : ""}`;
  switch (source.type) {
    case "csv":
      return {
        sql: `read_csv(${list}, delim = $hm_delim, header = $hm_header, quote = '"', escape = '"', sample_size = -1${file})`,
        values: { ...values, hm_delim: source.delimiter ?? ",", hm_header: source.header ?? true },
      };
    case "json":
      return {
        sql: `read_json(${list}, format = $hm_format, records = true, sample_size = -1${file})`,
        values: {
          ...values,
          hm_format: source.format === "ndjson" ? "newline_delimited" : "array",
        },
      };
    case "parquet":
      return { sql: `read_parquet(${list}${file})`, values };
  }
}

const utf8Order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * The paths a confined connection must allow to read a file source at file with loadSource: the
 * file, its escaped form when it exists, and for a glob the pattern and every file it matches.
 */
export async function sourcePaths(
  connection: DuckDBConnection,
  source: FileSource,
  file: string,
): Promise<string[]> {
  const pattern = globPattern(source, file);
  const matched = GLOB_CHARACTERS.test(source.path)
    ? (await connection.runAndReadAll("SELECT file FROM glob($hm_path)", { hm_path: pattern }))
        .getRows()
        .map((row) => String(row[0]))
    : [];
  const exists = await stat(file).then(
    () => true,
    () => false,
  );
  return [
    file,
    ...(exists ? [literalGlob(file)] : []),
    ...(matched.length > 0 ? [pattern] : []),
    ...matched,
    ...matched.map(literalGlob),
  ];
}

/** The glob that reads a file source at file: only the source's own path is a pattern. */
function globPattern(source: FileSource, file: string): string {
  const own = path.join(...normalizePath(source.path).split("/"));
  return GLOB_CHARACTERS.test(source.path) && file.endsWith(own)
    ? literalGlob(file.slice(0, file.length - own.length)) + own
    : literalGlob(file);
}

const DUCKDB_CATALOG = "__hm_duckdb";

const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;

interface Reader {
  connection: DuckDBConnection;
  close(): Promise<void>;
}

async function fileRelation(
  connection: DuckDBConnection,
  name: string,
  source: FileSource,
  file: string,
): Promise<{ sql: string; values: Record<string, DuckDBValue> }> {
  if (source.type === "sqlite")
    return { sql: await sqliteRelation(connection, name, source), values: {} };
  return readerSql(source, [file], false);
}

const SQLITE_COMPANIONS = ["-wal", "-shm", "-journal"];

// The bytes SQLite rewrites when a writer commits in rollback mode (the database header's change
// counter), starts or ends a transaction (the -journal header) or restarts the WAL after a
// checkpoint (the -wal header's salts): https://sqlite.org/fileformat.html
const SQLITE_HEADERS: readonly [suffix: string, bytes: number][] = [
  ["", 100],
  ["-wal", 32],
  ["-journal", 28],
];
const SQLITE_SNAPSHOT_ATTEMPTS = 20;

const missing = (error: unknown) => (error as { code?: unknown }).code === "ENOENT";

async function sqliteHeaders(file: string): Promise<string> {
  const heads: string[] = [];
  for (const [suffix, bytes] of SQLITE_HEADERS) {
    const handle = await open(file + suffix, "r").catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (handle === undefined) {
      heads.push("-");
      continue;
    }
    try {
      const head = Buffer.alloc(bytes);
      const { bytesRead } = await handle.read(head, 0, bytes, 0);
      heads.push(head.subarray(0, bytesRead).toString("hex"));
    } finally {
      await handle.close();
    }
  }
  return heads.join(" ");
}

// SQLite writes -shm when it reads a WAL and must write the database to roll back a hot -journal,
// so it only ever opens a private copy of the file set, writable, and rebuilds the copy's -shm from
// its -wal. A live writer can change one file of the set while another is copied.
async function snapshotSqlite(file: string, dir: string): Promise<string> {
  const target = path.join(dir, "source.db");
  for (let attempt = 1; ; attempt++) {
    for (const [suffix] of SQLITE_HEADERS) await rm(target + suffix, { force: true });
    const before = await sqliteHeaders(file);
    await copyFile(file, target, constants.COPYFILE_FICLONE);
    for (const [suffix] of SQLITE_HEADERS.slice(1)) {
      await copyFile(file + suffix, target + suffix, constants.COPYFILE_FICLONE).catch(
        (error: unknown) => {
          if (!missing(error)) throw error;
        },
      );
    }
    if ((await sqliteHeaders(file)) === before) return target;
    if (attempt === SQLITE_SNAPSHOT_ATTEMPTS) {
      throw new Error(
        `${file} changed every time it was copied; run the command again when its writer is idle`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
  }
}

// DuckDB loads persistent secrets and autoloads extensions when an instance starts, so a view in
// the file could otherwise read the network with the user's credentials; those settings must be
// given at creation, and lock_configuration keeps a view from turning them back on.
async function openReader(source: FileSource, file: string, writable?: string): Promise<Reader> {
  if (source.type !== "duckdb" && source.type !== "sqlite") {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    return {
      connection,
      close: async () => {
        connection.closeSync();
        instance.closeSync();
      },
    };
  }
  const own = source.type === "sqlite" && writable === undefined;
  const dir = own ? await mkdtemp(path.join(tmpdir(), "hatchmark-sqlite-")) : writable;
  const removeOwn = async () => {
    if (own && dir !== undefined) await rm(dir, { recursive: true, force: true });
  };
  const instance = await DuckDBInstance.create(":memory:", {
    allow_persistent_secrets: "false",
    autoload_known_extensions: "false",
    autoinstall_known_extensions: "false",
  }).catch(async (error: unknown) => {
    await removeOwn();
    throw error;
  });
  const connection = await instance.connect();
  const close = async () => {
    connection.closeSync();
    instance.closeSync();
    await removeOwn();
  };
  try {
    const opened =
      source.type === "sqlite" && dir !== undefined ? await snapshotSqlite(file, dir) : file;
    if (source.type === "sqlite") {
      await loadSqlite(connection, source);
      await connection.run("SET sqlite_all_varchar = true");
    }
    const companions = source.type === "duckdb" ? [".wal"] : SQLITE_COMPANIONS;
    await connection.run(
      `SET allowed_paths = [${[opened, ...companions.map((c) => opened + c)].map(sqlText).join(", ")}]`,
    );
    if (writable !== undefined) {
      await connection.run(`SET allowed_directories = [${sqlText(`${writable}${path.sep}`)}]`);
    }
    await connection.run("SET enable_external_access = false");
    await connection.run(
      `ATTACH ${sqlText(opened)} AS ${quote(DUCKDB_CATALOG)} (TYPE ${source.type}${source.type === "duckdb" ? ", READ_ONLY" : ""})`,
    );
    if (writable !== undefined) {
      await connection.run(`ATTACH ${sqlText(path.join(writable, "copy.duckdb"))} AS "__hm_out"`);
    }
    await connection.run("SET lock_configuration = true");
    return { connection, close };
  } catch (error) {
    await close();
    throw error;
  }
}

type SqliteAffinity = "INTEGER" | "TEXT" | "BLOB" | "REAL" | "NUMERIC";

/** SQLite's column affinity for a declared type, by the rules of https://sqlite.org/datatype3.html. */
function sqliteAffinity(declared: string): SqliteAffinity {
  const type = declared.toUpperCase();
  if (type.includes("INT")) return "INTEGER";
  if (/CHAR|CLOB|TEXT/.test(type)) return "TEXT";
  if (type.includes("BLOB") || type === "") return "BLOB";
  if (/REAL|FLOA|DOUB/.test(type)) return "REAL";
  return "NUMERIC";
}

const EXACT_DOUBLE_INTEGER = 9007199254740992;

async function sqliteRows(connection: DuckDBConnection, sql: string): Promise<(string | null)[][]> {
  const reader = await connection.runAndReadAll(
    `SELECT * FROM sqlite_query(${sqlText(DUCKDB_CATALOG)}, ${sqlText(sql)})`,
  );
  return reader.getRows().map((row) => row.map((v) => (v === null ? null : String(v))));
}

async function sqliteRelation(
  connection: DuckDBConnection,
  name: string,
  source: FileSource & { type: "sqlite" },
): Promise<string> {
  const locate = async (schema: string | undefined, relation: string) => ({
    table: schema === undefined ? quote(relation) : `${quote(schema)}.${quote(relation)}`,
    rows: (
      await sqliteRows(
        connection,
        `PRAGMA ${schema === undefined ? "" : `${quote(schema)}.`}table_xinfo(${sqlText(relation)})`,
      )
    )
      .filter((column) => column[6] !== "1")
      .map(([, column, declared]) => [column ?? null, declared ?? null]),
  });
  const dot = source.table.indexOf(".");
  let found = await locate(undefined, source.table);
  if (found.rows.length === 0 && dot > 0) {
    found = await locate(source.table.slice(0, dot), source.table.slice(dot + 1)).catch(
      () => found,
    );
  }
  const { table } = found;
  const columns = found.rows.map(([column, declared]) => {
    const type = (declared ?? "").trim();
    const affinity = sqliteAffinity(type);
    const upper = type.toUpperCase();
    const time =
      affinity === "NUMERIC" && /DATE|TIME/.test(upper)
        ? upper.includes("TIME")
          ? "TIMESTAMP"
          : "DATE"
        : undefined;
    const id = quote(column ?? "");
    const text = time === "DATE" ? `date(${id})` : `strftime('%Y-%m-%d %H:%M:%f', ${id})`;
    return { name: column ?? "", declared: type, affinity, time, id, text };
  });
  if (columns.length === 0) throw missingTable(name, source);
  const flags = columns.flatMap((c) => [
    `max(typeof(${c.id}) = 'integer')`,
    `max(typeof(${c.id}) = 'real')`,
    `max(typeof(${c.id}) = 'text')`,
    `max(typeof(${c.id}) = 'blob')`,
    c.time !== undefined
      ? `max(${c.id} IS NOT NULL AND ${c.text} IS NULL)`
      : `max(typeof(${c.id}) = 'integer' AND (${c.id} > ${EXACT_DOUBLE_INTEGER} OR ${c.id} < -${EXACT_DOUBLE_INTEGER}))`,
  ]);
  const [row = []] = await sqliteRows(connection, `SELECT ${flags.join(", ")} FROM ${table}`);
  const mismatch = async (column: (typeof columns)[number], where: string, exact = false) => {
    const [[found, value] = []] = await sqliteRows(
      connection,
      `SELECT typeof(${column.id}), CASE typeof(${column.id}) WHEN 'blob' THEN hex(${column.id}) ELSE CAST(${column.id} AS TEXT) END FROM ${table} WHERE ${where} LIMIT 1`,
    );
    const declared = column.declared === "" ? "without a type" : `declared ${column.declared}`;
    const kind = found === "real" ? "float" : found;
    return Object.assign(
      new Error(
        exact
          ? `column "${column.name}" ${sourceOf(name, source)} holds the integer value "${value}" beside float values, and a DOUBLE cannot keep it exactly`
          : `column "${column.name}" ${sourceOf(name, source)} is ${declared} but holds the ${kind} value "${value}"`,
      ),
      {
        code: "HM2043",
        help:
          column.time !== undefined
            ? "store ISO 8601 text such as 2025-01-05 10:00:00 or Julian day numbers; read Unix seconds through a view with datetime(col, 'unixepoch')"
            : "fix the stored values, or read the table through a view that casts the column, such as CAST(qty AS TEXT)",
      },
    );
  };
  const inner: string[] = [];
  const outer: string[] = [];
  for (const [i, column] of columns.entries()) {
    const [integer, real, text, blob, extra] = row.slice(i * 5, i * 5 + 5).map((v) => v === "1");
    const { id, affinity } = column;
    const c = `c${i}`;
    const kept = (render: string, cast: string) => {
      inner.push(`${render} AS ${c}`);
      outer.push(`${cast} AS ${quote(column.name)}`);
    };
    if (column.time !== undefined) {
      if (extra) throw await mismatch(column, `${id} IS NOT NULL AND ${column.text} IS NULL`);
      kept(column.text, `CAST(${c} AS ${column.time})`);
      continue;
    }
    const numeric = affinity === "INTEGER" || affinity === "REAL" || affinity === "NUMERIC";
    if (blob && (integer || real || text || numeric)) {
      throw await mismatch(column, `typeof(${id}) = 'blob'`);
    }
    if (text && (integer || real || affinity === "INTEGER" || affinity === "REAL")) {
      throw await mismatch(column, `typeof(${id}) = 'text'`);
    }
    if (real && affinity === "INTEGER") throw await mismatch(column, `typeof(${id}) = 'real'`);
    if (real && extra) {
      throw await mismatch(
        column,
        `typeof(${id}) = 'integer' AND (${id} > ${EXACT_DOUBLE_INTEGER} OR ${id} < -${EXACT_DOUBLE_INTEGER})`,
        true,
      );
    }
    if (blob) kept(`hex(${id})`, `unhex(${c})`);
    else if (text) kept(id, c);
    else if (real || (!integer && affinity !== "INTEGER" && affinity !== "TEXT")) {
      kept(
        `CASE typeof(${id}) WHEN 'real' THEN printf('%.17g', ${id}) ELSE CAST(${id} AS TEXT) END`,
        `CAST(${c} AS DOUBLE)`,
      );
    } else if (integer || affinity === "INTEGER")
      kept(`CAST(${id} AS TEXT)`, `CAST(${c} AS BIGINT)`);
    else kept(id, c);
  }
  return `(SELECT ${outer.join(", ")} FROM sqlite_query(${sqlText(DUCKDB_CATALOG)}, ${sqlText(`SELECT ${inner.join(", ")} FROM ${table}`)}))`;
}

const sourceOf = (name: string, source: FileSource) => {
  const engine = source.type === "duckdb" ? "DuckDB" : "SQLite";
  return name === "" ? `of ${engine} source ${source.path}` : `of ${engine} source "${name}"`;
};

const missingTable = (name: string, source: FileSource & { table: string }) =>
  Object.assign(
    new Error(`table "${source.table}" ${sourceOf(name, source)} is not in ${source.path}`),
    {
      code: "HM2042",
      help:
        source.type === "duckdb"
          ? "check the table name and its schema; a table without a schema is looked up in main"
          : "check the table name; SQLite matches it without regard to case",
    },
  );

async function loadSqlite(connection: DuckDBConnection, source: FileSource): Promise<void> {
  const network = networkSettings(process.env);
  try {
    await installExtension(connection, "sqlite", network);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw Object.assign(
      new Error(`cannot load DuckDB's sqlite extension for ${source.path}: ${text}`),
      {
        code: "HM2044",
        help: /signature/i.test(text)
          ? "the cached sqlite extension fails DuckDB's signature check: delete sqlite_scanner.duckdb_extension under ~/.duckdb/extensions and run again to download a signed copy"
          : "DuckDB downloads the sqlite extension once from extensions.duckdb.org; let this machine reach it",
      },
    );
  }
}

function fileDatabaseError(name: string, source: FileSource, error: unknown): unknown {
  if (source.type !== "duckdb" && source.type !== "sqlite") return error;
  const text = error instanceof Error ? error.message : String(error);
  if ((error as { code?: unknown }).code !== undefined) return error;
  const of = sourceOf(name, source);
  if (/^Catalog Error: (Table|Table or view) with name/.test(text))
    return missingTable(name, source);
  const mismatch =
    /^Mismatch Type Error: Invalid type in column "([^"]*)": column was declared as (\w+), found "([^"]*)" of type "(\w+)"/.exec(
      text,
    );
  if (mismatch !== null) {
    const [, column, declared, value, found] = mismatch;
    return Object.assign(
      new Error(
        `column "${column}" ${of} is declared ${declared} but holds the ${found} value "${value}"`,
      ),
      {
        code: "HM2043",
        help: "fix the stored values, or read the table through a view that casts the column, such as CAST(qty AS TEXT)",
      },
    );
  }
  const extension = /exists in the (\w+) extension/.exec(text)?.[1];
  if (
    extension !== undefined ||
    /^Permission Error: Cannot access directory .*extensions/.test(text)
  ) {
    return Object.assign(
      new Error(
        `"${source.table}" ${of} needs ${extension !== undefined ? `DuckDB's ${extension} extension` : "DuckDB's extensions"}, which Hatchmark does not load for a database file`,
      ),
      {
        code: "HM2015",
        help: "store the rows in a table of the file, or declare the data the view reads as its own source in hatchmark.yaml",
      },
    );
  }
  if (/^Permission Error:/.test(text)) {
    return Object.assign(
      new Error(
        `"${source.table}" ${of} reads a file or URL outside ${source.path}, which Hatchmark does not open`,
      ),
      {
        code: "HM2015",
        help: "declare that file as its own source in hatchmark.yaml and join it in a metric, or store the rows in a table of the DuckDB file",
      },
    );
  }
  return error;
}

// DuckDB's CREATE TABLE AS keeps each file's rows in order only with preserve_insertion_order,
// and a source column named rowid hides the table's rowid, so it is renamed for the load.
/**
 * Loads a file source into a temporary table. A DuckDB or SQLite source is first copied into a new
 * directory under copies, which the connection must be allowed to read.
 */
export async function loadSource(
  connection: DuckDBConnection,
  name: string,
  source: FileSource,
  file: string,
  options: { fileIndex?: string; copies?: string } = {},
): Promise<LoadedSource> {
  const listed = await connection.runAndReadAll("SELECT file FROM glob($hm_path)", {
    hm_path: globPattern(source, file),
  });
  const files = listed
    .getRows()
    .map((row) => String(row[0]))
    .sort(utf8Order);
  const catalog = `__hm_duckdb_${name}`;
  const copied =
    source.type === "duckdb" || source.type === "sqlite"
      ? await isolatedCopy(name, source, file, options.copies ?? tmpdir())
      : undefined;
  try {
    return await loadRows(
      connection,
      name,
      source,
      file,
      files,
      catalog,
      copied,
      options.fileIndex,
    );
  } finally {
    if (copied !== undefined) await rm(copied, { recursive: true, force: true });
  }
}

async function isolatedCopy(
  name: string,
  source: FileSource,
  file: string,
  parent: string,
): Promise<string> {
  const dir = await mkdtemp(path.join(parent, "hatchmark-duckdb-"));
  try {
    const reader = await openReader(source, file, dir);
    try {
      const { sql } = await fileRelation(reader.connection, name, source, file);
      await reader.connection.run(`CREATE TABLE "__hm_out"."data" AS SELECT * FROM ${sql}`);
    } finally {
      await reader.close();
    }
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw fileDatabaseError(name, source, error);
  }
}

async function loadRows(
  connection: DuckDBConnection,
  name: string,
  source: FileSource,
  file: string,
  files: string[],
  catalog: string,
  copied: string | undefined,
  fileIndex: string | undefined,
): Promise<LoadedSource> {
  if (copied !== undefined) {
    await connection.run(
      `ATTACH ${sqlText(path.join(copied, "copy.duckdb"))} AS ${quote(catalog)} (TYPE duckdb, READ_ONLY)`,
    );
  }
  const reader = readerSql(
    copied !== undefined && (source.type === "duckdb" || source.type === "sqlite")
      ? { ...source, table: "data" }
      : source,
    files.length > 0 ? files : [file],
    true,
    catalog,
  );
  const described = await connection.runAndReadAll(
    `DESCRIBE SELECT * FROM ${reader.sql}`,
    reader.values,
  );
  const names = described.getRows().map((row) => String(row[0]));
  const reserved = names.find((n) => n !== "__hm_file" && n.toLowerCase().startsWith("__hm_"));
  if (reserved !== undefined) {
    throw new Error(
      `source "${name}" has a column "${reserved}"; names starting with __hm_ are reserved (HM2017)`,
    );
  }
  const rowid = names.find((n) => n.toLowerCase() === "rowid");
  const load = quote(`__hm_load_${name}`);
  const table = quote(`__hm_source_${name}`);
  await connection.run(
    `CREATE TEMP TABLE ${load} AS SELECT * ${rowid ? `RENAME (${quote(rowid)} AS "__hm_rowid") ` : ""}FROM ${reader.sql}`,
    reader.values,
  );
  const position = `list_position([${files.map((_, i) => `$hm_f${i}`).join(", ")}], "__hm_file")`;
  await connection.run(
    `CREATE TEMP TABLE ${table} AS SELECT * EXCLUDE ("__hm_file")${rowid ? ` RENAME ("__hm_rowid" AS ${quote(rowid)})` : ""}, row_number() OVER (ORDER BY ${files.length > 1 ? `${position}, ` : ""}rowid) AS ${ORDINAL}${fileIndex === undefined ? "" : `, ${position} AS ${quote(fileIndex)}`} FROM ${load}`,
    files.length > 1 || fileIndex !== undefined
      ? Object.fromEntries(files.map((f, i) => [`hm_f${i}`, f]))
      : {},
  );
  await connection.run(`DROP TABLE ${load}`);
  if (copied !== undefined) await connection.run(`DETACH ${quote(catalog)}`);
  const columns = (await connection.runAndReadAll(`DESCRIBE SELECT * FROM ${table}`))
    .getRows()
    .map((row) => ({ name: String(row[0]), type: String(row[1]) }))
    .filter((c) => c.name !== "__hm_ord");
  const [count] = (await connection.runAndReadAll(`SELECT count(*) FROM ${table}`)).getRows();
  return {
    name,
    relation: table,
    columns,
    ...(source.timezone !== undefined ? { timezone: source.timezone } : {}),
    magnitudes: new Map(),
    empty: (source.type === "csv" || source.type === "json") && count?.[0] === 0n,
  };
}

// DuckDB sums floats in a thread-dependent order; 15 significant digits are the ones every order
// agrees on.
function canonicalFloat(value: number): number | null {
  return Number.isFinite(value) ? Number(value.toPrecision(15)) : null;
}

function measureValue(value: DuckDBValue, type: string): number | null {
  if (typeof value === "number") {
    return type === "DOUBLE" || type === "FLOAT" ? canonicalFloat(value) : value;
  }
  if (typeof value === "bigint") return Number(value);
  if (value instanceof DuckDBDecimalValue) return decimalNumber(value.value, value.scale);
  return null;
}

function toValue(value: DuckDBValue): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
  }
  if (value instanceof DuckDBDateValue) return value.toString();
  if (value instanceof DuckDBDecimalValue) {
    const number = decimalNumber(value.value, value.scale);
    return numberUnscaled(number, value.scale) === value.value
      ? number
      : decimalText(value.value, value.scale);
  }
  return String(value);
}

function resultType(type: string): QueryResult["columns"][number]["type"] {
  if (type === "VARCHAR") return "string";
  if (type === "BOOLEAN") return "boolean";
  if (type === "DATE") return "date";
  if (isTimestamp(type)) return "timestamp";
  if (type === '"NULL"' || type === "NULL") return "null";
  return "number";
}

async function execute(
  connection: DuckDBConnection,
  source: LoadedSource,
  query: PlannedQuery,
  context: ExecutionContext,
): Promise<QueryResult> {
  const built = querySql(source, query, context);
  const reader = await run(connection, built);
  return resultOf(
    query,
    built,
    reader.columnTypes().map(String),
    reader.getRows(),
    await impreciseColumns(connection, source, built.components),
  );
}

async function executeMany(
  connection: DuckDBConnection,
  source: LoadedSource,
  query: PlannedQuery,
  contexts: ExecutionContext[],
): Promise<QueryResult[]> {
  if (contexts.length < 2 || readsRawSql(query)) {
    const out: QueryResult[] = [];
    for (const context of contexts) out.push(await execute(connection, source, query, context));
    return out;
  }
  const batch = async (some: ExecutionContext[]) =>
    some.length === 1 && some[0] !== undefined
      ? [await execute(connection, source, query, some[0])]
      : (await executeTagged(connection, source, query, some, batchQuerySql(source, query, some)))
          .results;
  const results: (QueryResult | undefined)[] = contexts.map(() => undefined);
  const rest: number[] = [];
  const of = (group: number[]) => group.flatMap((at) => contexts.slice(at, at + 1));
  const fanning: number[][] = [];
  for (const group of fanGroups(query, contexts)) {
    if (fans(query, of(group))) fanning.push(group);
    else rest.push(...group);
  }
  const fanned = fanGroupsQuerySql(source, query, fanning.map(of));
  if (fanned !== undefined) {
    const order = fanning.flat();
    const ran = await executeTagged(connection, source, query, of(order), fanned);
    for (const [k, result] of ran.results.entries()) results[order[k] ?? -1] = result;
    rest.push(...ran.empty.flatMap((k) => order.slice(k, k + 1)));
  }
  if (rest.length > 0) {
    const rerun = await batch(rest.flatMap((at) => contexts.slice(at, at + 1)));
    for (const [k, at] of rest.entries()) results[at] = rerun[k];
  }
  return results.map((result) => {
    if (result === undefined) throw new Error("a context of the batch has no result");
    return result;
  });
}

async function executeTagged(
  connection: DuckDBConnection,
  source: LoadedSource,
  query: PlannedQuery,
  contexts: ExecutionContext[],
  built: BuiltQuery,
): Promise<{ results: QueryResult[]; empty: number[] }> {
  const reader = await run(connection, built);
  const types = reader.columnTypes().map(String).slice(1);
  const byTag = contexts.map((): DuckDBValue[][] => []);
  for (const row of reader.getRows()) byTag[Number(row[0])]?.push(row.slice(1));
  const imprecise = await impreciseColumns(connection, source, built.components);
  return {
    results: byTag.map((rows) => resultOf(query, built, types, rows, imprecise)),
    empty: byTag.flatMap((rows, at) => (rows.length === 0 ? [at] : [])),
  };
}

/**
 * DuckDB loads persistent secrets and autoloads extensions as an instance starts, so these are set
 * at creation; a sql metric then cannot read the network with the user's credentials or load a
 * scanner such as sqlite_scanner.
 */
const CONFINED = {
  allow_persistent_secrets: "false",
  autoload_known_extensions: "false",
  autoinstall_known_extensions: "false",
};

/**
 * Opens a scratch directory under the state directory's tmp when the project has database or
 * remote sources, else in the system temp directory, after removing the abandoned scratch
 * directories of executors, data sessions and the database stores in both. dirs are directories
 * inside it that beat also recreates; the caller may add to them later.
 */
export async function openScratch(options: {
  config: ProjectConfig;
  state: string;
  sweep: string;
  dirs?: string[];
}): Promise<Scratch> {
  await removeAbandonedScratch(path.join(options.sweep, "tmp"), [
    "hatchmark-executor-",
    "hatchmark-db-",
    "hatchmark-remote-",
  ]);
  await removeAbandonedScratch(tmpdir(), ["hatchmark-executor-", "hatchmark-hive-"]);
  const stateTmp = path.join(options.state, "tmp");
  const dir = Object.values(options.config.sources).some(
    (s) => isDatabaseSource(s) || isRemoteSource(s),
  )
    ? await mkdir(stateTmp, { recursive: true })
        .then(() => mkdtemp(path.join(stateTmp, "hatchmark-executor-")))
        .catch(() => mkdtemp(path.join(tmpdir(), "hatchmark-executor-")))
    : await mkdtemp(path.join(tmpdir(), "hatchmark-executor-"));
  return ownScratch(dir, options.dirs);
}

/**
 * Copies of local file sources for a dev server or MCP host to share across the executors and data
 * sessions it opens; close removes them.
 */
export async function openStagedSources(options: {
  config: ProjectConfig;
  state: string;
}): Promise<StagedSources> {
  const scratch = await openScratch({ ...options, sweep: options.state });
  return stagedSources(scratch.dir, () => scratch.remove());
}

/** The files and directories a confined connection may still read. */
interface Access {
  paths: string[];
  directories: string[];
}

/**
 * Turns off DuckDB's external access, so the connection reads only access's paths and
 * directories, loads and installs no extension, and attaches no other database. DuckDB refuses
 * to turn external access back on, or to change the allowed paths, while the instance runs.
 */
async function confine(connection: DuckDBConnection, access: Access): Promise<void> {
  await connection.run(`SET allowed_paths = [${access.paths.map(sqlText).join(", ")}]`);
  await connection.run(
    `SET allowed_directories = [${access.directories.map((d) => sqlText(`${d}${path.sep}`)).join(", ")}]`,
  );
  await connection.run("SET enable_external_access = false");
}

const OUTSIDE_SOURCES =
  /^(Permission Error|Extension Autoloading Error)|Loading external extensions is disabled|but it exists in the \S+ extension/;

interface Isolated {
  instance: DuckDBInstance;
  connection: DuckDBConnection;
  loaded: Record<string, LoadedSource>;
}

interface Plan {
  on: DuckDBConnection;
  source: LoadedSource;
  poisoned?: boolean;
}

async function run(connection: DuckDBConnection, built: BuiltQuery) {
  if (built.serial) await oneSelect(connection, built.text);
  const threads = built.serial
    ? (await connection.runAndReadAll("SELECT current_setting('threads')")).getRows()[0]?.[0]
    : undefined;
  if (built.serial) await connection.run("SET threads = 1");
  const bound = boundParams(built.params);
  return connection
    .runAndReadAll(built.text, bound.values, bound.types)
    .finally(() =>
      built.serial ? connection.run(`SET threads = ${Number(threads ?? 1)}`) : undefined,
    );
}

async function oneSelect(connection: DuckDBConnection, text: string): Promise<void> {
  const statements = await connection.extractStatements(text);
  const type = statements.count === 1 ? (await statements.prepare(0)).statementType : undefined;
  if (type === StatementType.SELECT) return;
  throw new DatabaseError(
    "HM2015",
    "a sql metric ends the query Hatchmark builds around it and runs SQL statements of its own",
    "write the sql metric as one SQL expression, such as sum(amount) - sum(refund)",
  );
}

function resultOf(
  query: PlannedQuery,
  built: BuiltQuery,
  types: string[],
  all: DuckDBValue[][],
  imprecise: { column: string; maxAbs: number }[],
): QueryResult {
  const { components, groupingAt, large: shownMetrics } = built;
  const grouped = query.dimensions.length > 0;
  const dimCount = query.dimensions.length;
  const masks = new Map(
    query.groupingSets.map((set, i) => [
      query.dimensions.reduce(
        (mask, _, d) => (set.includes(d) ? mask : mask | (1 << (dimCount - 1 - d))),
        0,
      ),
      i,
    ]),
  );
  const groupingSet: number[] = [];
  const nonFinite: { row: number; column: number; value: NonFinite }[] = [];
  const rows = all.map((row, r) => {
    if (grouped) groupingSet.push(masks.get(Number(row[groupingAt])) ?? -1);
    row.slice(0, dimCount + components.length).forEach((value, column) => {
      if (typeof value !== "number" || Number.isFinite(value)) return;
      nonFinite.push({
        row: r,
        column,
        value: Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity",
      });
    });
    return row
      .slice(0, dimCount + components.length)
      .map((value, i) => (i < dimCount ? toValue(value) : measureValue(value, types[i] ?? "")));
  });
  const windows = groupingAt + (grouped ? 1 : 0);
  const shownLarge = shownMetrics.flatMap((metric, i) => {
    const value = all[0]?.[windows + i];
    const maxAbs = typeof value === "number" ? canonicalFloat(value) : null;
    return maxAbs !== null && maxAbs >= FLOAT_CENTS_LIMIT ? [{ metric, maxAbs }] : [];
  });
  const sqlLarge = query.measures.flatMap(({ metric, combine }) => {
    if (combine.op !== "identity") return [];
    const j = components.findIndex((c) => c.id === combine.component);
    if (components[j]?.aggregate !== "sql" || !isFloat(types[dimCount + j])) return [];
    const maxAbs = rows.reduce((max, row) => {
      const value = row[dimCount + j];
      return typeof value === "number" ? Math.max(max, Math.abs(value)) : max;
    }, 0);
    return maxAbs >= FLOAT_CENTS_LIMIT ? [{ metric, maxAbs }] : [];
  });
  const large = [...shownLarge, ...sqlLarge];
  const floats = components
    .filter((_, j) => ["DOUBLE", "FLOAT"].includes(types[dimCount + j] ?? ""))
    .map((c) => c.id);
  const decimals = Object.fromEntries(
    components.flatMap((c, j) => {
      const type = types[dimCount + j] ?? "";
      if (/^U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?$/.test(type)) {
        const unsafe = all.some((row) => {
          const value = row[dimCount + j];
          return typeof value === "bigint" && !Number.isSafeInteger(Number(value));
        });
        return unsafe ? [[c.id, 0]] : [];
      }
      const scale = /^DECIMAL\(\d+,(\d+)\)$/.exec(type)?.[1];
      return scale === undefined ? [] : [[c.id, Number(scale)]];
    }),
  );
  const scaled = Object.fromEntries(
    components.flatMap((c, j) => {
      const scale = decimals[c.id];
      if (scale === undefined) return [];
      const texts = all.map((row, r) => {
        const cell = row[dimCount + j];
        const exact =
          cell instanceof DuckDBDecimalValue
            ? cell.value
            : typeof cell === "bigint"
              ? cell
              : typeof cell === "number" && Number.isInteger(cell)
                ? BigInt(cell)
                : undefined;
        if (exact === undefined) return null;
        const value = rows[r]?.[dimCount + j];
        return typeof value === "number" && numberUnscaled(value, scale) === exact
          ? null
          : exact.toString();
      });
      return texts.some((t) => t !== null) ? [[c.id, texts]] : [];
    }),
  );
  const unrounded = Object.fromEntries(
    components.flatMap((c, j) => {
      if (!query.unrounded || c.reaggregate !== "sum" || !floats.includes(c.id)) return [];
      const sums = all.map((row, r) => {
        const raw = row[dimCount + j];
        return typeof raw === "number" && Number.isFinite(raw) && raw !== rows[r]?.[dimCount + j]
          ? raw
          : null;
      });
      return sums.some((v) => v !== null) ? [[c.id, sums]] : [];
    }),
  );
  return {
    columns: [
      ...query.dimensions.map((d, i) => ({
        name: d.column,
        type: d.kind === "time" ? ("date" as const) : resultType(types[i] ?? ""),
      })),
      ...components.map((c) => ({ name: c.id, type: "number" as const })),
    ],
    rows,
    ...(query.groupingSets.length > 1 ? { groupingSet } : {}),
    ...(imprecise.length > 0 ? { imprecise } : {}),
    ...(large.length > 0 ? { large } : {}),
    ...(nonFinite.length > 0 ? { nonFinite } : {}),
    ...(floats.length > 0 ? { floats } : {}),
    ...(Object.keys(decimals).length > 0 ? { decimals } : {}),
    ...(Object.keys(scaled).length > 0 ? { scaled } : {}),
    ...(Object.keys(unrounded).length > 0 ? { unrounded } : {}),
  };
}

const FLOAT_ACCURACY_LIMIT = 1e15;

const FLOAT_CENTS_LIMIT = 1e13;

async function impreciseColumns(
  connection: DuckDBConnection,
  source: LoadedSource,
  components: MeasureComponent[],
): Promise<{ column: string; maxAbs: number }[]> {
  const names = new Set<string>();
  for (const c of components) {
    if ((c.aggregate !== "sum" && c.aggregate !== "avg") || c.column === undefined) continue;
    const found = column(source, c.column);
    if (isFloat(found.type)) names.add(found.name);
  }
  const out: { column: string; maxAbs: number }[] = [];
  for (const name of [...names].sort()) {
    let magnitude = source.magnitudes.get(name);
    if (magnitude === undefined) {
      magnitude = connection
        .runAndReadAll(
          `SELECT max(abs(${quote(name)})) FILTER (WHERE isfinite(${quote(name)})) FROM ${source.relation}`,
        )
        .then((r) => {
          const value = r.getRows()[0]?.[0];
          return typeof value === "number" ? value : null;
        });
      source.magnitudes.set(name, magnitude);
    }
    const maxAbs = await magnitude;
    if (maxAbs !== null && maxAbs > FLOAT_ACCURACY_LIMIT) out.push({ column: name, maxAbs });
  }
  return out;
}
