import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  access,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import { VERSION } from "@hatchmark/render/version.js";
import {
  canonicalJson,
  type DashboardExecutor,
  type ExecutionContext,
  type PlannedQuery,
  type QueryResult,
  readsRawSql,
  type SqlExecutor,
  type TimeColumn,
} from "../compiler/index.js";
import {
  isDatabaseSource,
  isRemoteSource,
  normalizePath,
  type ProjectConfig,
  planningSources,
  sourceCompanions,
} from "../spec/index.js";
import { createDatabaseStore, type DatabaseStore } from "./database.js";
import { openableSource, openInside } from "./inside.js";
import {
  companionChanged,
  missingFile,
  sqliteHeaders,
  sqliteReadInside,
  stableSqliteCopy,
} from "./sqlite-set.js";
import { copyPath, literalGlob, shownPath, stateDir } from "./state.js";

const readSources = (query: PlannedQuery): string[] => [
  query.source,
  ...Object.keys(query.tables ?? {}),
];

const CACHE_FORMAT = 1;

export const CACHE_DIR = ".hatchmark/cache";

/** The files a key covers, as stored in an entry and shown by explain. */
export interface DataFile {
  source: string;
  /** Project-relative POSIX path. */
  file: string;
  bytes: number;
  sha256: string;
  /** For a database source: when its local copy was fetched, ISO 8601 UTC. */
  fetched_at?: string;
}

/** What explain shows for one query. */
export interface CacheProbe {
  status: "hit" | "miss" | "stale" | "off";
  /** When the entry used (hit) or the older entry (stale) was written, ISO 8601 UTC. */
  stored_at?: string;
  /** For stale: what differs from the older entry. */
  changed?: ("data" | "engine" | "context")[];
  /** For stale with changed data: the files whose contents differ. */
  changed_files?: string[];
  /** The data files the key covers, with their current fingerprints. */
  data?: DataFile[];
  /** Why the cache is off, for status "off". */
  reason?: string;
}

export interface CacheStats {
  enabled: boolean;
  dir: string;
  hits: number;
  misses: number;
  written: number;
  reason?: string;
}

export type CachedExecutor = SqlExecutor & {
  close(): Promise<void>;
  stats(): CacheStats;
  /** The cache status of a query whose SQL explain printed, in the context it printed it. */
  probe(queryId: string): Promise<CacheProbe | undefined>;
};

interface Header {
  format: number;
  key: string;
  parts: KeyParts;
  stored_at: string;
  meta: Record<string, unknown>;
  storage: Storage[];
  rows: number;
  grouping: boolean;
}

interface KeyParts {
  format: number;
  engine: string;
  kind: "query" | "horizon";
  subject: string;
  context: string;
  data: DataFile[];
}

type Storage = "double" | "varchar" | "boolean" | "json";

type BatchMeta = Omit<QueryResult, "rows" | "groupingSet"> & { rows: number; grouped: boolean };

type InnerExecutor = DashboardExecutor & { close(): Promise<void>; sql?: SqlExecutor["sql"] };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

let engineHash: Promise<string> | undefined;

async function engineFingerprint(duckdb: string): Promise<string> {
  engineHash ??= (async () => {
    const hash = createHash("sha256").update(`hatchmark ${VERSION}\n`);
    const base = new URL("../", import.meta.url);
    for (const dir of ["compiler", "node", "spec"]) {
      const root = fileURLToPath(new URL(`${dir}/`, base));
      const files = (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((e) => e.isFile())
        .map((e) => path.join(e.parentPath, e.name))
        .sort();
      for (const file of files) {
        hash.update(`${dir}/${path.relative(root, file).split(path.sep).join("/")}\n`);
        hash.update(await readFile(file));
      }
    }
    return hash.digest("hex");
  })();
  return sha256(`${await engineHash}\n${duckdb}`);
}

async function hashFile(
  handle: FileHandle,
  copy?: string,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const read = handle.createReadStream({ start: 0, autoClose: false });
  const count = (chunk: Buffer) => {
    hash.update(chunk);
    bytes += chunk.length;
  };
  if (copy === undefined) {
    for await (const chunk of read) count(chunk as Buffer);
  } else {
    await pipeline(
      read,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          count(chunk);
          yield chunk;
        }
      },
      createWriteStream(copy, { flags: "wx" }),
    );
  }
  return { bytes, sha256: hash.digest("hex") };
}

const KIND_DIR = {
  query: `cache/v${CACHE_FORMAT}/q`,
  horizon: `cache/v${CACHE_FORMAT}/h`,
} as const;

const CACHE_DIRS = [KIND_DIR.query, KIND_DIR.horizon, "tmp"];

async function unsafeDir(
  root: string,
  state: string,
  under: string,
  writing = true,
): Promise<string | undefined> {
  let at = state;
  for (const part of ["", ...under.split("/")]) {
    at = path.join(at, part);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(at);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      return `${shownPath(root, at)} cannot be read (${code ?? String(error)})`;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return `${shownPath(root, at)} is not a real directory`;
    }
    const needed = constants.R_OK | constants.X_OK | (writing ? constants.W_OK : 0);
    if (
      !(await access(at, needed).then(
        () => true,
        () => false,
      ))
    ) {
      return `${shownPath(root, at)} is not ${writing ? "readable and writable" : "readable"}`;
    }
  }
  return undefined;
}

function storageOf(values: unknown[]): Storage {
  let kind: Storage | undefined;
  for (const value of values) {
    if (value === null) continue;
    const next: Storage | undefined =
      typeof value === "number"
        ? "double"
        : typeof value === "boolean"
          ? "boolean"
          : typeof value === "string" && !/\p{Surrogate}/u.test(value)
            ? "varchar"
            : undefined;
    if (next === undefined || (kind !== undefined && kind !== next)) return "json";
    kind = next;
  }
  return kind ?? "varchar";
}

const SQL_TYPE: Record<Storage, string> = {
  double: "DOUBLE",
  varchar: "VARCHAR",
  boolean: "BOOLEAN",
  json: "VARCHAR",
};

/**
 * Wraps an executor with the build cache. readOnly (explain) reads entries but never writes.
 * root is the project directory; config the project's hatchmark.yaml.
 */
export async function createCachedExecutor(options: {
  root: string;
  config: ProjectConfig;
  /**
   * Makes the executor, rooted at the project or at a snapshot of its data files; state stands in
   * for that root's .hatchmark.
   */
  createInner(
    root: string,
    databases: DatabaseStore | undefined,
    state: string,
    snapshot: boolean,
  ): Promise<InnerExecutor>;
  readOnly?: boolean;
  /**
   * Where database sources' rows come from, and whose state directory holds the cache; a store of
   * its own over process.env when absent.
   */
  databases?: DatabaseStore;
  sweep?: boolean;
}): Promise<CachedExecutor> {
  const { root, config } = options;
  const state = options.databases?.state ?? stateDir(root, process.env);
  const stats: CacheStats = {
    enabled: true,
    dir: shownPath(root, path.join(state, "cache")),
    hits: 0,
    misses: 0,
    written: 0,
  };
  const turnOff = (reason: string) => {
    if (!stats.enabled) return;
    stats.enabled = false;
    stats.reason = reason;
  };
  const failure = (doing: string, error: unknown) =>
    `${doing} failed (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))})`;
  for (const under of CACHE_DIRS) {
    if (options.readOnly && under === "tmp") continue;
    const unsafe = await unsafeDir(root, state, under, !options.readOnly);
    if (unsafe !== undefined) turnOff(unsafe);
  }
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  await connection.run("SET TimeZone = 'UTC'");
  await connection.run("SET preserve_insertion_order = true");
  const version = (
    await connection.runAndReadAll("SELECT library_version, source_id FROM pragma_version()")
  )
    .getRows()[0]
    ?.map(String)
    .join(" ");
  const engine = await engineFingerprint(version ?? "unknown");

  const lazy = <T>(make: () => Promise<T>) => {
    let made: Promise<T> | undefined;
    return { get: () => (made ??= make()), made: () => made };
  };
  const snapshotting = stats.enabled && !options.readOnly;
  const scratch = path.join(state, "tmp");
  const snapshot = path.join(scratch, randomUUID());
  let snapshotted = false;
  const ownStore =
    options.databases === undefined &&
    Object.values(config.sources).some((s) => isDatabaseSource(s) || isRemoteSource(s))
      ? createDatabaseStore({ root, env: process.env, readOnly: options.readOnly === true })
      : undefined;
  const databases = options.databases ?? ownStore;
  const projectExecutor = lazy(() => options.createInner(root, databases, state, false));
  const snapshotExecutor = lazy(() =>
    options.createInner(snapshot, databases, path.join(snapshot, ".hatchmark"), true),
  );

  const fingerprints = new Map<string, Promise<DataFile>>();
  const sqliteSets = new Map<string, Promise<DataFile[]>>();
  const fingerprint = (source: string, file: string, generated = false): Promise<DataFile> => {
    const original = generated ? copyPath(root, state, file) : path.join(root, ...file.split("/"));
    const memo = `${original}\n${file}`;
    let found = fingerprints.get(memo);
    if (found === undefined) {
      found = (async () => {
        if (file.startsWith("../") || path.posix.isAbsolute(file)) {
          throw new Error(`${file} is outside the project`);
        }
        if (snapshotting && copyPath(root, state, file) !== original) {
          throw new Error(`${file} would share its snapshot with a database copy`);
        }
        const handle = generated ? await open(original) : (await openInside(root, original)).handle;
        try {
          if (!snapshotting) return { source, file, ...(await hashFile(handle)) };
          const copy = path.join(snapshot, ...file.split("/"));
          try {
            snapshotted = true;
            await mkdir(path.dirname(copy), { recursive: true });
            return { source, file, ...(await hashFile(handle, copy)) };
          } catch (error) {
            turnOff(failure(`copying ${file} into ${shownPath(root, scratch)}`, error));
            throw error;
          }
        } finally {
          await handle.close();
        }
      })();
      fingerprints.set(memo, found);
    }
    return found;
  };
  const dataFiles = async (sources: string[]): Promise<DataFile[] | undefined> => {
    const files = sources.every(
      (s) => config.sources[s] !== undefined && config.sources[s].type !== "lookup",
    );
    const names = files ? sources : Object.keys(config.sources).sort();
    try {
      const out: DataFile[] = [];
      for (const name of names) {
        const s = config.sources[name];
        if (s === undefined || s.type === "lookup") continue;
        if (isDatabaseSource(s) || isRemoteSource(s)) {
          if (databases === undefined || (s.type === "postgres" && s.read === "aggregate")) {
            return undefined;
          }
          const copy = await databases.copy(name, s);
          out.push({ ...(await fingerprint(name, copy.file, true)), fetched_at: copy.stored_at });
          continue;
        }
        const main = path.join(root, ...normalizePath(s.path).split("/"));
        await openableSource(root, s, main);
        const fingerprintSet = async () => {
          const set = [await fingerprint(name, normalizePath(s.path))];
          for (const companion of sourceCompanions(s)) {
            const file = `${normalizePath(s.path)}${companion}`;
            const present = await stat(path.join(root, ...file.split("/"))).then(
              () => true,
              () => false,
            );
            if (!present) continue;
            const data = await fingerprint(name, file).catch(async (error: unknown) => {
              const at = path.join(root, ...file.split("/"));
              if (s.type !== "sqlite" || !(await companionChanged(root, at, error))) throw error;
              fingerprints.delete(`${path.join(root, ...file.split("/"))}\n${file}`);
              await rm(path.join(snapshot, ...file.split("/")), { force: true });
              return undefined;
            });
            if (data !== undefined) set.push(data);
          }
          return set;
        };
        if (s.type !== "sqlite") {
          out.push(...(await fingerprintSet()));
          continue;
        }
        const headers = async () => {
          const opened: FileHandle[] = [];
          try {
            return await sqliteHeaders(async (suffix) => {
              const handle = await openInside(root, main + suffix).then(
                (o) => o.handle,
                async (error: unknown) => {
                  if (missingFile(error)) return undefined;
                  if (suffix !== "" && (await companionChanged(root, main + suffix, error))) {
                    return undefined;
                  }
                  throw error;
                },
              );
              if (handle !== undefined) opened.push(handle);
              return handle;
            });
          } finally {
            await Promise.all(opened.map((handle) => handle.close()));
          }
        };
        const forget = async (set: DataFile[]) => {
          for (const { file } of set) {
            fingerprints.delete(`${path.join(root, ...file.split("/"))}\n${file}`);
            await rm(path.join(snapshot, ...file.split("/")), { force: true });
          }
        };
        let set = sqliteSets.get(main);
        if (set === undefined) {
          set = stableSqliteCopy(main, headers, fingerprintSet, forget, () =>
            sqliteReadInside(root, main),
          );
          sqliteSets.set(main, set);
          set.catch(() => sqliteSets.delete(main));
        }
        out.push(...(await set).map((data) => ({ ...data, source: name })));
      }
      return out;
    } catch {
      return undefined;
    }
  };

  const keyParts = async (
    kind: KeyParts["kind"],
    sources: string[],
    subject: unknown,
    context: unknown,
  ): Promise<KeyParts | undefined> => {
    const data = await dataFiles(sources);
    if (data === undefined) return undefined;
    return {
      format: CACHE_FORMAT,
      engine,
      kind,
      subject: sha256(canonicalJson(subject)),
      context: sha256(canonicalJson(context ?? null)),
      data,
    };
  };

  const entryDir = (kind: KeyParts["kind"]) => path.join(state, ...KIND_DIR[kind].split("/"));
  const entryName = (id: string, key: string) => `${id}.${key.slice(0, 32)}.parquet`;

  const readHeader = async (file: string): Promise<Header | undefined> => {
    try {
      const rows = (
        await connection.runAndReadAll(
          "SELECT decode(value) FROM parquet_kv_metadata($file) WHERE decode(key) = 'hatchmark'",
          { file: literalGlob(file) },
        )
      ).getRows();
      const text = rows[0]?.[0];
      if (typeof text !== "string") return undefined;
      return JSON.parse(Buffer.from(text, "base64").toString("utf8")) as Header;
    } catch {
      return undefined;
    }
  };

  const read = async (
    kind: KeyParts["kind"],
    id: string,
    key: string,
  ): Promise<{ header: Header; rows: unknown[][]; grouping?: number[] } | undefined> => {
    if (!stats.enabled) return undefined;
    const file = path.join(entryDir(kind), entryName(id, key));
    used.add(file);
    const info = await lstat(file).catch(() => undefined);
    if (info === undefined || !info.isFile()) return undefined;
    const header = await readHeader(file);
    if (header?.format !== CACHE_FORMAT || header.key !== key) return undefined;
    try {
      const reader = await connection.runAndReadAll(
        "SELECT * FROM read_parquet($file) ORDER BY __hm_row",
        { file: literalGlob(file) },
      );
      const all = reader.getRows();
      const width = header.storage.length;
      if (
        all.length !== header.rows ||
        reader.columnCount !== width + 1 + (header.grouping ? 1 : 0)
      ) {
        return undefined;
      }
      const grouping: number[] = [];
      const rows = all.map((row, r) => {
        if (Number(row[0]) !== r) throw new Error("rows out of order");
        if (header.grouping) grouping.push(Number(row[width + 1]));
        return header.storage.map((storage, i) => decode(storage, row[i + 1]));
      });
      return { header, rows, ...(header.grouping ? { grouping } : {}) };
    } catch {
      return undefined;
    }
  };

  const used = new Set<string>();
  const pending: {
    kind: KeyParts["kind"];
    id: string;
    key: string;
    parts: KeyParts;
    meta: Record<string, unknown>;
    rows: unknown[][];
    grouping?: number[];
  }[] = [];

  const write = async (entry: (typeof pending)[number]) => {
    const target = entryDir(entry.kind);
    const width =
      entry.rows[0]?.length ?? (entry.meta.columns as unknown[] | undefined)?.length ?? 0;
    const storage = Array.from({ length: width }, (_, i) =>
      storageOf(entry.rows.map((row) => row[i])),
    );
    const header: Header = {
      format: CACHE_FORMAT,
      key: entry.key,
      parts: entry.parts,
      stored_at: new Date().toISOString(),
      meta: entry.meta,
      storage,
      rows: entry.rows.length,
      grouping: entry.grouping !== undefined,
    };
    const encoded = Buffer.from(JSON.stringify(header), "utf8").toString("base64");
    const table = `"__hm_cache_${randomUUID().replaceAll("-", "")}"`;
    const columns = [
      '"__hm_row" INTEGER',
      ...storage.map((s, i) => `"c${i}" ${SQL_TYPE[s]}`),
      ...(entry.grouping ? ['"__hm_grouping" INTEGER'] : []),
    ];
    await connection.run(`CREATE TEMP TABLE ${table} (${columns.join(", ")})`);
    try {
      const appender = await connection.createAppender(table.slice(1, -1));
      entry.rows.forEach((row, r) => {
        appender.appendInteger(r);
        storage.forEach((s, i) => {
          const value = row[i];
          if (value === null) appender.appendNull();
          else if (s === "json") appender.appendVarchar(JSON.stringify(value));
          else if (s === "double") appender.appendDouble(value as number);
          else if (s === "boolean") appender.appendBoolean(value as boolean);
          else appender.appendVarchar(value as string);
        });
        if (entry.grouping) appender.appendInteger(entry.grouping[r] ?? -1);
        appender.endRow();
      });
      appender.closeSync();
      await mkdir(target, { recursive: true });
      const unsafe = await unsafeDir(root, state, KIND_DIR[entry.kind]);
      if (unsafe !== undefined) {
        turnOff(unsafe);
        return;
      }
      const final = path.join(target, entryName(entry.id, entry.key));
      const fresh = `${final}.${randomUUID()}.tmp`;
      await connection.run(
        `COPY ${table} TO '${fresh.replaceAll("'", "''")}' (FORMAT parquet, KV_METADATA {hatchmark: '${encoded}'})`,
      );
      await rename(fresh, final).catch(async (error) => {
        await rm(fresh, { force: true });
        throw error;
      });
      used.add(final);
      stats.written++;
    } finally {
      await connection.run(`DROP TABLE IF EXISTS ${table}`);
    }
  };

  const explained = new Map<string, { query: PlannedQuery; context: ExecutionContext }>();
  const plannedInput = (query: PlannedQuery) =>
    [[query.source, query.input] as const, ...Object.entries(query.tables ?? {})].every(
      ([name, input]) => {
        const configured = planningSources(config.sources)[name];
        return configured !== undefined && canonicalJson(configured) === canonicalJson(input);
      },
    );

  const horizonId = (column: TimeColumn) => `h_${sha256(canonicalJson(column)).slice(0, 16)}`;

  return {
    async execute(query, context) {
      const parts =
        plannedInput(query) && !readsRawSql(query)
          ? await keyParts("query", readSources(query), query, context)
          : undefined;
      if (parts === undefined || !stats.enabled) {
        stats.misses++;
        const copied = snapshotting && (await dataFiles(readSources(query))) !== undefined;
        return (await (copied ? snapshotExecutor : projectExecutor).get()).execute(query, context);
      }
      const key = sha256(canonicalJson(parts));
      const hit = await read("query", query.id, key);
      if (hit !== undefined) {
        stats.hits++;
        const { columns, ...rest } = hit.header.meta as unknown as Omit<
          QueryResult,
          "rows" | "groupingSet"
        >;
        return {
          columns,
          rows: hit.rows,
          ...(hit.grouping !== undefined ? { groupingSet: hit.grouping } : {}),
          ...rest,
        };
      }
      stats.misses++;
      const result = await (snapshotting ? snapshotExecutor : projectExecutor)
        .get()
        .then((executor) => executor.execute(query, context));
      const { rows, groupingSet, ...meta } = result;
      pending.push({
        kind: "query",
        id: query.id,
        key,
        parts,
        meta,
        rows,
        ...(groupingSet !== undefined ? { grouping: groupingSet } : {}),
      });
      return result;
    },
    async executeMany(query, contexts) {
      const run = async (executor: InnerExecutor) => {
        if (executor.executeMany !== undefined) return executor.executeMany(query, contexts);
        const out: QueryResult[] = [];
        for (const context of contexts) out.push(await executor.execute(query, context));
        return out;
      };
      const parts =
        plannedInput(query) && !readsRawSql(query)
          ? await keyParts("query", readSources(query), query, contexts)
          : undefined;
      if (parts === undefined || !stats.enabled) {
        stats.misses++;
        const copied = snapshotting && (await dataFiles(readSources(query))) !== undefined;
        return run(await (copied ? snapshotExecutor : projectExecutor).get());
      }
      const key = sha256(canonicalJson(parts));
      const hit = await read("query", query.id, key);
      if (hit !== undefined) {
        stats.hits++;
        let at = 0;
        return (hit.header.meta.batch as BatchMeta[]).map(({ rows, grouped, columns, ...rest }) => {
          const from = at;
          at += rows;
          return {
            columns,
            rows: hit.rows.slice(from, at),
            ...(grouped ? { groupingSet: hit.grouping?.slice(from, at) ?? [] } : {}),
            ...rest,
          } as QueryResult;
        });
      }
      stats.misses++;
      const ran = await run(await (snapshotting ? snapshotExecutor : projectExecutor).get());
      const grouped = ran.some((result) => result.groupingSet !== undefined);
      pending.push({
        kind: "query",
        id: query.id,
        key,
        parts,
        meta: {
          batch: ran.map(
            ({ rows, groupingSet, ...meta }): BatchMeta => ({
              ...meta,
              rows: rows.length,
              grouped: groupingSet !== undefined,
            }),
          ),
        },
        rows: ran.flatMap((result) => result.rows),
        ...(grouped
          ? { grouping: ran.flatMap((result) => result.groupingSet ?? result.rows.map(() => -1)) }
          : {}),
      });
      return ran;
    },
    async horizon(column) {
      const source = planningSources(config.sources)[column.source];
      const parts = await keyParts("horizon", [column.source], { column, source }, null);
      if (parts === undefined || !stats.enabled) {
        return (await projectExecutor.get()).horizon(column);
      }
      const key = sha256(canonicalJson(parts));
      const id = horizonId(column);
      const hit = await read("horizon", id, key);
      if (hit !== undefined) {
        return hit.header.meta as unknown as Awaited<ReturnType<DashboardExecutor["horizon"]>>;
      }
      const result = await (snapshotting ? snapshotExecutor : projectExecutor)
        .get()
        .then((executor) => executor.horizon(column));
      pending.push({ kind: "horizon", id, key, parts, meta: { ...result }, rows: [] });
      return result;
    },
    async sql(query, context) {
      const executor = await projectExecutor.get();
      if (executor.sql === undefined) throw new Error("this executor cannot print SQL");
      explained.set(query.id, { query, context });
      return executor.sql(query, context);
    },
    async probe(queryId) {
      const seen = explained.get(queryId);
      if (seen === undefined) return undefined;
      const { query, context } = seen;
      if (!stats.enabled)
        return { status: "off", ...(stats.reason ? { reason: stats.reason } : {}) };
      if (readsRawSql(query)) {
        return {
          status: "off",
          reason: "raw SQL metrics are never cached; this query always runs",
        };
      }
      const parts = await keyParts("query", readSources(query), query, context);
      if (parts === undefined) {
        return { status: "off", reason: "a data file of this query cannot be read" };
      }
      const key = sha256(canonicalJson(parts));
      const data = parts.data;
      const hit = await read("query", query.id, key);
      if (hit !== undefined) return { status: "hit", stored_at: hit.header.stored_at, data };
      const target = entryDir("query");
      const names = (await readdir(target).catch(() => [] as string[])).filter(
        (n) => n.startsWith(`${query.id}.`) && n.endsWith(".parquet"),
      );
      const headers = [];
      for (const name of names) {
        const older = await readHeader(path.join(target, name));
        if (older?.format === CACHE_FORMAT) headers.push(older);
      }
      const sameContext = headers.filter((h) => h.parts.context === parts.context);
      for (const older of sameContext.length > 0 ? sameContext : headers) {
        const changed: NonNullable<CacheProbe["changed"]> = [];
        if (older.parts.engine !== parts.engine) changed.push("engine");
        if (older.parts.context !== parts.context) changed.push("context");
        const before = new Map(older.parts.data.map((d) => [d.file, d.sha256]));
        const files = data.filter((d) => before.get(d.file) !== d.sha256).map((d) => d.file);
        if (files.length > 0 || older.parts.data.length !== data.length) changed.unshift("data");
        return {
          status: "stale",
          stored_at: older.stored_at,
          changed,
          ...(files.length > 0 ? { changed_files: files } : {}),
          data,
        };
      }
      return { status: "miss", data };
    },
    stats: () => ({ ...stats }),
    async close() {
      try {
        for (const entry of pending) {
          if (options.readOnly || !stats.enabled) break;
          await write(entry).catch((error) => turnOff(failure("writing a cache entry", error)));
        }
        for (const kind of ["query", "horizon"] as const) {
          if (options.readOnly || !options.sweep || !stats.enabled) break;
          const unsafe = await unsafeDir(root, state, KIND_DIR[kind]);
          if (unsafe !== undefined) {
            turnOff(unsafe);
            break;
          }
          const target = entryDir(kind);
          try {
            for (const name of await readdir(target).catch((error) => {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
              throw error;
            })) {
              const file = path.join(target, name);
              if (name.endsWith(".parquet") && !used.has(file)) await rm(file, { force: true });
            }
          } catch (error) {
            turnOff(failure("removing unused cache entries", error));
          }
        }
      } finally {
        connection.closeSync();
        instance.closeSync();
        for (const executor of [projectExecutor.made(), snapshotExecutor.made()]) {
          if (executor !== undefined) await (await executor).close();
        }
        await ownStore?.close();
        if (snapshotted) await rm(snapshot, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

function decode(storage: Storage, value: unknown): unknown {
  if (value === null) return null;
  switch (storage) {
    case "double":
      if (typeof value !== "number") throw new Error("expected a number");
      return value;
    case "boolean":
      if (typeof value !== "boolean") throw new Error("expected a boolean");
      return value;
    case "varchar":
      if (typeof value !== "string") throw new Error("expected a string");
      return value;
    case "json":
      if (typeof value !== "string") throw new Error("expected JSON text");
      return JSON.parse(value);
  }
}
