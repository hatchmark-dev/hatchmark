import { constants, createWriteStream } from "node:fs";
import { type FileHandle, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { type FileSource, normalizePath } from "../spec/index.js";
import { insideProject, leavesProject, openableSource, SourceRefused } from "./inside.js";

const COMPANIONS: Partial<Record<FileSource["type"], string[]>> = {
  duckdb: [".wal"],
  sqlite: ["-wal", "-shm", "-journal"],
};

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

const shown = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

/**
 * Opens file, a regular file inside root, and checks that the file opened is the one its resolved
 * path names: a link swapped between the open and the check is tried once more and then refused
 * with HM2074.
 */
async function openInside(root: string, file: string, suffix: string): Promise<Opened> {
  await insideProject(root, file);
  if (!(await stat(file)).isFile()) {
    throw new SourceRefused(
      "HM2010",
      `"${shown(root, file)}" is not a regular file`,
      "point the source at a data file; a folder, pipe or device is not read",
    );
  }
  for (let attempt = 0; ; attempt++) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      const target = await realpath(file);
      const named = await stat(target, { bigint: true });
      if (
        opened.isFile() &&
        !(await leavesProject(root, target)) &&
        named.dev === opened.dev &&
        named.ino === opened.ino
      ) {
        return {
          suffix,
          handle,
          identity: [
            suffix,
            opened.dev,
            opened.ino,
            opened.size,
            opened.mtimeNs,
            opened.ctimeNs,
          ].map(String),
        };
      }
    } catch (error) {
      await handle.close();
      throw error;
    }
    await handle.close();
    if (attempt > 0) {
      throw new SourceRefused(
        "HM2074",
        `"${shown(root, file)}" changed while it was read, and the file read is not the one inside the project`,
        "copy the data file into the project, or point the source at a file inside it",
      );
    }
  }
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
    const opened = [await openInside(root, file, "")];
    try {
      for (const suffix of COMPANIONS[source.type] ?? []) {
        const companion = file + suffix;
        const present = await stat(companion).then(
          () => true,
          () => false,
        );
        if (present) opened.push(await openInside(root, companion, suffix));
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
          const at = path.join(dir, String(made++));
          const copy = path.join(at, ...normalizePath(source.path).split("/"));
          await mkdir(path.dirname(copy), { recursive: true });
          for (const { suffix, handle } of opened) {
            await pipeline(
              handle.createReadStream({ start: 0, autoClose: false }),
              createWriteStream(copy + suffix, { flags: "wx" }),
            );
          }
          return { stamp, dir: at, copy };
        } finally {
          await Promise.all(opened.map(({ handle }) => handle.close()));
        }
      })();
      held.set(file, next);
      return next.then((entry) => entry.copy);
    },
    close: remove,
  };
}
