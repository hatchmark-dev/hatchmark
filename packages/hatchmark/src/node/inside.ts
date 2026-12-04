import { realpath, stat } from "node:fs/promises";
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
