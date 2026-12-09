import { createWriteStream } from "node:fs";
import { type FileHandle, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { type FileSource, normalizePath, sourceCompanions } from "../spec/index.js";
import { openableSource, openInside } from "./inside.js";
import {
  companionChanged,
  sqliteHeaders,
  sqliteReadInside,
  stableSqliteCopy,
} from "./sqlite-set.js";

interface Held {
  stamp: string;
  dir: string;
  copy: string;
}

interface Opened {
  suffix: string;
  handle: FileHandle;
  identity: string[];
}

/**
 * Copies of local file sources in dir, a folder that holds only the copies and no links, so SQL
 * granted dir reaches nothing else whatever path it writes. A copy is kept while the file a source
 * opens to, and its companions, keep their identity, size and times, and replaced otherwise.
 */
export interface StagedSources {
  dir: string;
  /**
   * The copy of the file source at file, made or kept. Rejects with SourceRefused as
   * openableSource does, every time, and then drops the source's copy.
   */
  copy(root: string, source: FileSource, file: string): Promise<string>;
  /** The number of copies made so far. */
  readonly copies: number;
  /** Removes dir and every copy in it. */
  close(): Promise<void>;
}

async function openIdentified(root: string, file: string, suffix: string): Promise<Opened> {
  const { handle, opened } = await openInside(root, file);
  return {
    suffix,
    handle,
    identity: [suffix, opened.dev, opened.ino, opened.size, opened.mtimeNs, opened.ctimeNs].map(
      String,
    ),
  };
}

export function stagedSources(
  dir: string,
  remove: () => Promise<void> = () => rm(dir, { recursive: true, force: true }),
): StagedSources {
  const held = new Map<string, Promise<Held>>();
  let made = 0;
  const drop = async (entry: Held | undefined) => {
    if (entry !== undefined) await rm(entry.dir, { recursive: true, force: true });
  };
  const openAll = async (root: string, source: FileSource, file: string) => {
    await openableSource(root, source, file);
    const opened = [await openIdentified(root, file, "")];
    try {
      for (const suffix of sourceCompanions(source)) {
        const companion = file + suffix;
        const present = await stat(companion).then(
          () => true,
          () => false,
        );
        if (!present) continue;
        const companionOpened = await openIdentified(root, companion, suffix).catch(
          async (error: unknown) => {
            if (source.type === "sqlite" && (await companionChanged(root, companion, error))) {
              return undefined;
            }
            throw error;
          },
        );
        if (companionOpened !== undefined) opened.push(companionOpened);
      }
      return opened;
    } catch (error) {
      await Promise.all(opened.map(({ handle }) => handle.close()));
      throw error;
    }
  };
  return {
    dir,
    get copies() {
      return made;
    },
    copy(root, source, file) {
      const previous = held.get(file) ?? Promise.resolve(undefined);
      const next = (async () => {
        const before = await previous.catch(() => undefined);
        let opened: Opened[];
        try {
          opened = await openAll(root, source, file);
        } catch (error) {
          await drop(before);
          throw error;
        }
        const close = (set: Opened[]) => Promise.all(set.map(({ handle }) => handle.close()));
        try {
          const stamp = JSON.stringify(opened.map(({ identity }) => identity));
          if (
            before?.stamp === stamp &&
            (await stat(before.copy).then(
              () => true,
              () => false,
            ))
          ) {
            return before;
          }
          await drop(before);
          const copySet = async (): Promise<Held> => {
            const at = path.join(dir, String(made++));
            const copy = path.join(at, ...normalizePath(source.path).split("/"));
            await mkdir(path.dirname(copy), { recursive: true });
            for (const { suffix, handle } of opened) {
              await pipeline(
                handle.createReadStream({ start: 0, autoClose: false }),
                createWriteStream(copy + suffix, { flags: "wx" }),
              );
            }
            return { stamp: JSON.stringify(opened.map(({ identity }) => identity)), dir: at, copy };
          };
          if (source.type !== "sqlite") return await copySet();
          let fresh = true;
          return await stableSqliteCopy(
            file,
            async () => {
              if (!fresh) {
                const reopened = await openAll(root, source, file);
                await close(opened);
                opened = reopened;
              }
              fresh = false;
              return sqliteHeaders(
                async (suffix) => opened.find((o) => o.suffix === suffix)?.handle,
              );
            },
            copySet,
            drop,
            async () => {
              const release = await sqliteReadInside(root, file);
              if (release === undefined) return undefined;
              try {
                const reopened = await openAll(root, source, file);
                await close(opened);
                opened = reopened;
                return release;
              } catch (error) {
                release();
                throw error;
              }
            },
          );
        } finally {
          await close(opened);
        }
      })();
      held.set(file, next);
      return next.then((entry) => entry.copy);
    },
    close: remove,
  };
}
