import { realpath } from "node:fs/promises";
import path from "node:path";

export class OutsideProject extends Error {
  readonly code = "HM2074";
  readonly help = "copy the data file into the project, or point the source at a file inside it";
  constructor(root: string, file: string) {
    super(
      `"${path.relative(root, file).split(path.sep).join("/")}" leads outside the project through a link`,
    );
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

/** Rejects with OutsideProject when file leads outside root through a link. */
export async function insideProject(root: string, file: string): Promise<void> {
  if (await leavesProject(root, file)) throw new OutsideProject(root, file);
}
