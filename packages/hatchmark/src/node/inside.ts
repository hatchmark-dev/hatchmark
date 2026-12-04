import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { type FileSource, isLocalGlob } from "../spec/index.js";

export class SourceRefused extends Error {
  constructor(
    readonly code: "HM2010" | "HM2016" | "HM2074",
    message: string,
    readonly help: string,
  ) {
    super(message);
  }
}

/**
 * Whether file exists and, once every link in it is resolved, lies outside root's own resolved
 * directory. False when either cannot be resolved, such as a missing file or a link loop.
 */
export async function leavesProject(root: string, file: string): Promise<boolean> {
  const [base, target] = await Promise.all([
    realpath(root).catch(() => undefined),
    realpath(file).catch(() => undefined),
  ]);
  if (base === undefined || target === undefined) return false;
  return target !== base && !target.startsWith(base + path.sep);
}

/** Whether file exists but is not a regular file, such as a folder or a pipe. Never opens it. */
export function notRegularFile(file: string): Promise<boolean> {
  return stat(file).then(
    (s) => !s.isFile(),
    () => false,
  );
}

/** Rejects with SourceRefused (HM2010) when file exists but is not a regular file. */
export async function regularFile(root: string, file: string): Promise<void> {
  if (!(await notRegularFile(file))) return;
  throw new SourceRefused(
    "HM2010",
    `"${path.relative(root, file).split(path.sep).join("/")}" is not a regular file`,
    "point the source at a data file; a folder, pipe or device is not read",
  );
}

/**
 * Opens file, a regular file inside root, without blocking on a pipe or device, and checks that the
 * file opened is a regular file and the one its resolved path names: a link or file swapped between
 * the check and the open is tried once more and then refused with HM2074.
 */
export async function openInside(
  root: string,
  file: string,
): Promise<{ handle: FileHandle; opened: BigIntStats }> {
  await insideProject(root, file);
  await regularFile(root, file);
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
        return { handle, opened };
      }
    } catch (error) {
      await handle.close();
      throw error;
    }
    await handle.close();
    if (attempt > 0) {
      throw new SourceRefused(
        "HM2074",
        `"${path.relative(root, file).split(path.sep).join("/")}" changed while it was read, and the file read is not the one inside the project`,
        "copy the data file into the project, or point the source at a file inside it",
      );
    }
  }
}

/** Rejects with SourceRefused (HM2074) when file leads outside root through a link. */
export async function insideProject(root: string, file: string): Promise<void> {
  if (!(await leavesProject(root, file))) return;
  throw new SourceRefused(
    "HM2074",
    `"${path.relative(root, file).split(path.sep).join("/")}" leads outside the project through a link`,
    "copy the data file into the project, or point the source at a file inside it",
  );
}

/**
 * Rejects with SourceRefused unless the local file source at file may be opened: its path holds no
 * glob character (HM2016) and does not lead outside root through a link (HM2074).
 */
export async function openableSource(
  root: string,
  source: FileSource,
  file: string,
): Promise<void> {
  if (isLocalGlob(source)) {
    throw new SourceRefused(
      "HM2016",
      `the path "${source.path}" contains a glob character (*, ? or [)`,
      "rename the file so its path has no *, ? or [",
    );
  }
  await insideProject(root, file);
}
