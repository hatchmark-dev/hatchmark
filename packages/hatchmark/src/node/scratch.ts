import { rmSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const HEARTBEAT = "heartbeat";
const HEARTBEAT_MS = 30_000;
const ABANDONED_MS = 10 * 60_000;

/** A scratch directory that a running process owns. */
export interface Scratch {
  dir: string;
  /** Recreates dir and dirs if a sweep removed them, and refreshes the heartbeat. */
  beat(): Promise<void>;
  /** Stops the heartbeat. */
  stop(): void;
  /** Stops the heartbeat, waits for a refresh in flight and removes dir. */
  remove(): Promise<void>;
}

/**
 * Takes ownership of dir, creating it: its heartbeat stays fresh until stop, so
 * removeAbandonedScratch leaves it alone, and process exit removes it. dirs are directories
 * inside it that beat also recreates; the caller may add to them later.
 */
export async function ownScratch(dir: string, dirs: string[] = []): Promise<Scratch> {
  const removeOnExit = () => rmSync(dir, { recursive: true, force: true });
  process.on("exit", removeOnExit);
  let stopped = false;
  const beats = new Set<Promise<void>>();
  const beat = async () => {
    if (stopped) return;
    const refreshing = (async () => {
      await mkdir(dir, { recursive: true });
      for (const inner of dirs) await mkdir(inner, { recursive: true });
      await writeFile(path.join(dir, HEARTBEAT), "");
    })();
    beats.add(refreshing);
    try {
      await refreshing;
    } finally {
      beats.delete(refreshing);
    }
  };
  try {
    await beat();
  } catch (error) {
    process.off("exit", removeOnExit);
    throw error;
  }
  const beating = setInterval(() => {
    beat().catch(() => undefined);
  }, HEARTBEAT_MS);
  beating.unref();
  const stop = () => {
    stopped = true;
    clearInterval(beating);
  };
  return {
    dir,
    beat,
    stop,
    async remove() {
      stop();
      await Promise.allSettled(beats);
      process.off("exit", removeOnExit);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Removes the scratch directories in dir named with one of prefixes whose heartbeat is older
 * than ABANDONED_MS: their owner stopped without closing, in this process or another one,
 * possibly in another container that shares the state directory.
 */
export async function removeAbandonedScratch(dir: string, prefixes: string[]): Promise<void> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const entry of entries.filter((e) => prefixes.some((p) => e.startsWith(p)))) {
    const at = path.join(dir, entry);
    const beat = await stat(path.join(at, HEARTBEAT))
      .catch(() => stat(at))
      .catch(() => undefined);
    if (beat === undefined || Date.now() - beat.mtimeMs <= ABANDONED_MS) continue;
    await rm(at, { recursive: true, force: true }).catch(() => undefined);
  }
}
