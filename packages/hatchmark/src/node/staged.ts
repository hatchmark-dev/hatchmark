import { constants } from "node:fs";
import { copyFile, mkdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { type FileSource, normalizePath } from "../spec/index.js";
import { insideProject, openableSource } from "./inside.js";

const COMPANIONS: Partial<Record<FileSource["type"], string[]>> = {
  duckdb: [".wal"],
  sqlite: ["-wal", "-shm", "-journal"],
};

interface Held {
  stamp: string;
  dir: string;
  copy: string;
}

/**
 * Copies of local file sources in dir, a folder that holds only the copies and no links, so SQL
 * granted dir reaches nothing else whatever path it writes. A copy is kept while the file a source
 * resolves to, and its companions, keep their identity, size and times, and replaced otherwise.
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

export function stagedSources(
  dir: string,
  remove: () => Promise<void> = () => rm(dir, { recursive: true, force: true }),
): StagedSources {
  const held = new Map<string, Promise<Held>>();
  let made = 0;
  const drop = async (entry: Held | undefined) => {
    if (entry !== undefined) await rm(entry.dir, { recursive: true, force: true });
  };
  const files = async (root: string, source: FileSource, file: string) => {
    await openableSource(root, source, file);
    const found: { from: string; suffix: string }[] = [{ from: await realpath(file), suffix: "" }];
    for (const suffix of COMPANIONS[source.type] ?? []) {
      const companion = file + suffix;
      if (
        !(await stat(companion).then(
          () => true,
          () => false,
        ))
      )
        continue;
      await insideProject(root, companion);
      found.push({ from: await realpath(companion), suffix });
    }
    return found;
  };
  const identify = async (found: { from: string; suffix: string }[]) =>
    JSON.stringify(
      await Promise.all(
        found.map(async ({ from, suffix }) => {
          const s = await stat(from, { bigint: true });
          return [
            suffix,
            from,
            String(s.dev),
            String(s.ino),
            String(s.size),
            String(s.mtimeNs),
            String(s.ctimeNs),
          ];
        }),
      ),
    );
  return {
    dir,
    get copies() {
      return made;
    },
    copy(root, source, file) {
      const previous = held.get(file) ?? Promise.resolve(undefined);
      const next = (async () => {
        const before = await previous.catch(() => undefined);
        let found: { from: string; suffix: string }[];
        try {
          found = await files(root, source, file);
        } catch (error) {
          await drop(before);
          throw error;
        }
        const stamp = await identify(found);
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
        const at = path.join(dir, String(made++));
        const copy = path.join(at, ...normalizePath(source.path).split("/"));
        await mkdir(path.dirname(copy), { recursive: true });
        for (const { from, suffix } of found) {
          await copyFile(from, copy + suffix, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        }
        return { stamp, dir: at, copy };
      })();
      held.set(file, next);
      return next.then((entry) => entry.copy);
    },
    close: remove,
  };
}
