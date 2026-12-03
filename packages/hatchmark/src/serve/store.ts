import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { ServeState } from "./refresher.js";

const HASHED = /\.[0-9a-f]{10}\.[a-z0-9]+$/;
const ASSET_RETENTION = 7 * 86_400_000;

export interface StateStore {
  workspace: string;
  /** Hashed assets of recent builds, so pages served before a swap still load theirs. */
  assets: string;
  /** False when the build's asset directory is not a real directory, so nothing was kept from it. */
  keepAssets(build: string, now: Date): Promise<boolean>;
  saveState(state: ServeState): Promise<void>;
  load(): Promise<ServeState>;
  newBuildDir(at: Date): string;
  save(state: ServeState, keep: (string | undefined)[]): Promise<void>;
}

export function createStateStore(stateDir: string): StateStore {
  const builds = path.join(stateDir, "builds");
  const file = path.join(stateDir, "state.json");
  let writes: Promise<void> = Promise.resolve();
  const writeState = (state: ServeState): Promise<void> => {
    const write = async () => {
      await mkdir(stateDir, { recursive: true });
      const staged = `${file}.${randomUUID()}.tmp`;
      await writeFile(staged, `${JSON.stringify(state, null, 2)}\n`);
      await rename(staged, file);
    };
    const next = writes.then(write, write);
    writes = next.catch(() => {});
    return next;
  };
  return {
    workspace: path.join(stateDir, "workspace"),
    assets: path.join(stateDir, "assets"),
    async keepAssets(build, now) {
      const pool = path.join(stateDir, "assets");
      await mkdir(pool, { recursive: true });
      const source = path.join(build, "_hatchmark");
      const kind = await lstat(source).then(
        (s) => (s.isDirectory() ? "directory" : "other"),
        () => "missing",
      );
      const names = (
        kind === "directory" ? await readdir(source, { withFileTypes: true }).catch(() => []) : []
      )
        .filter((entry) => entry.isFile() && HASHED.test(entry.name))
        .map((entry) => entry.name);
      for (const name of names) {
        const kept = path.join(pool, name);
        if (
          !(await stat(kept).then(
            (s) => s.isFile(),
            () => false,
          ))
        ) {
          const staged = `${kept}.${randomUUID()}.tmp`;
          await copyFile(path.join(source, name), staged);
          await rename(staged, kept);
        }
        await utimes(kept, now, now);
      }
      const current = new Set(names);
      for (const name of await readdir(pool)) {
        if (current.has(name)) continue;
        const file = path.join(pool, name);
        const info = await stat(file).catch(() => undefined);
        if (
          info === undefined ||
          now.getTime() - info.mtimeMs > ASSET_RETENTION ||
          !HASHED.test(name)
        )
          await rm(file, { force: true });
      }
      return kind !== "other";
    },
    async load() {
      const text = await readFile(file, "utf8").catch(() => undefined);
      const saved = text === undefined ? undefined : (JSON.parse(text) as Partial<ServeState>);
      const runs = Array.isArray(saved?.runs) ? saved.runs : [];
      const current =
        typeof saved?.current === "string" &&
        path.dirname(saved.current) === builds &&
        (await readdir(saved.current).then(
          () => true,
          () => false,
        ))
          ? saved.current
          : undefined;
      const outage = saved?.outage;
      return {
        runs,
        ...(current !== undefined && typeof saved?.updated_at === "string"
          ? {
              current,
              updated_at: saved.updated_at,
              ...(typeof saved.build === "string" ? { build: saved.build } : {}),
            }
          : {}),
        ...(saved?.last_failure ? { last_failure: saved.last_failure } : {}),
        ...(typeof outage?.started_at === "string" && typeof outage.timeout_ms === "number"
          ? { outage: { started_at: outage.started_at, timeout_ms: outage.timeout_ms } }
          : {}),
        ...(saved?.late_notified === true ? { late_notified: true } : {}),
      };
    },
    saveState: (state) => writeState(state),
    newBuildDir: (at) =>
      path.join(builds, `${at.toISOString().replaceAll(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`),
    async save(state, keep) {
      await writeState(state);
      const kept = new Set(keep.filter((k): k is string => k !== undefined));
      for (const name of await readdir(builds).catch(() => [] as string[])) {
        const dir = path.join(builds, name);
        if (!kept.has(dir)) await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
