import { constants } from "node:fs";
import { type FileHandle, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { ProjectHost } from "../spec/index.js";
import { createDatabaseStore, type DatabaseStore } from "./database.js";

const REGION_VALUES = 10_000;

/**
 * Where a project file lives on disk: its normalised, slash-separated path joined under root, so
 * drive letters and separators inside it never re-root the result.
 */
export function projectPath(root: string, file: string, paths: path.PlatformPath = path): string {
  return paths.join(root, ...file.split("/"));
}

/**
 * The Node.js ProjectHost: reads files under root, reads the columns of Parquet and JSON sources
 * with DuckDB (loaded only when a project has such a source), and the columns of database sources
 * with the connection strings in env.
 */
export function nodeProjectHost(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  store?: DatabaseStore,
): ProjectHost {
  const resolve = (file: string): string => projectPath(root, file);
  let databases = store;
  return {
    label: root,
    readText: (file) => readFile(resolve(file), "utf8").catch(() => undefined),
    async listFiles(dir) {
      const entries = await readdir(resolve(dir), { withFileTypes: true }).catch(() => []);
      return entries.filter((e) => e.isFile()).map((e) => e.name);
    },
    async listDirs(dir) {
      const entries = await readdir(resolve(dir), { withFileTypes: true }).catch(() => []);
      return entries.filter((e) => e.isDirectory()).map((e) => e.name);
    },
    listNames: (dir) => readdir(resolve(dir)).catch(() => []),
    isFile: (file) =>
      stat(resolve(file)).then(
        (s) => s.isFile(),
        () => false,
      ),
    async readHead(file, bytes) {
      const handle = await open(resolve(file), "r").catch(() => undefined);
      if (handle === undefined) return undefined;
      try {
        return await readStart(handle, bytes);
      } finally {
        await handle.close();
      }
    },
    async leavesProject(file) {
      const [base, target] = await Promise.all([
        realpath(root).catch(() => undefined),
        realpath(resolve(file)).catch(() => undefined),
      ]);
      if (base === undefined || target === undefined) return false;
      return target !== base && !target.startsWith(base + path.sep);
    },
    async readAsset(file, bytes) {
      const [base, target] = await Promise.all([
        realpath(root).catch(() => undefined),
        realpath(resolve(file)).catch(() => undefined),
      ]);
      if (base === undefined || target === undefined) return undefined;
      if (!target.startsWith(base + path.sep)) return undefined;
      if (!(await stat(target).catch(() => undefined))?.isFile()) return undefined;
      const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK).catch(
        () => undefined,
      );
      if (handle === undefined) return undefined;
      try {
        if (!(await handle.stat()).isFile()) return undefined;
        return await readStart(handle, bytes);
      } finally {
        await handle.close();
      }
    },
    async columns(file, source) {
      const { describeColumns } = await import("./duckdb.js");
      return describeColumns(resolve(file), source);
    },
    async columnTypes(file, source) {
      const { describeColumnTypes } = await import("./duckdb.js");
      return describeColumnTypes(resolve(file), source);
    },
    async regionValues(file, source, column) {
      const { distinctColumnValues } = await import("./duckdb.js");
      return distinctColumnValues(resolve(file), source, column, REGION_VALUES);
    },
    variableSet: (name) => (env[name] ?? "") !== "",
    database(name, source) {
      databases ??= createDatabaseStore({ root, env });
      return databases.describe(name, source);
    },
  };
}

async function readStart(
  handle: FileHandle,
  bytes: number,
): Promise<{ text: string; bytes: Uint8Array; complete: boolean }> {
  const buffer = new Uint8Array(bytes + 1);
  const { bytesRead } = await handle.read(buffer, 0, bytes + 1, 0);
  const read = buffer.slice(0, Math.min(bytesRead, bytes));
  return { text: new TextDecoder().decode(read), bytes: read, complete: bytesRead <= bytes };
}
