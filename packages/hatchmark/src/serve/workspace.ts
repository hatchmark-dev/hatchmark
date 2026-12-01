import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { looksLikeFavicon } from "../spec/index.js";

const SKIPPED = new Set([".hatchmark", ".git", "node_modules", "hatchmark.env"]);
const BUILD_MANIFEST = path.join("_hatchmark", "manifest.json");

async function isBuildOutput(dir: string): Promise<boolean> {
  return stat(path.join(dir, BUILD_MANIFEST)).then(
    (s) => s.isFile(),
    () => false,
  );
}

const CHUNK = 1 << 20;

async function sameBytes(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([open(a, "r"), open(b, "r")]);
  try {
    const x = Buffer.alloc(CHUNK);
    const y = Buffer.alloc(CHUNK);
    for (;;) {
      const [l, r] = await Promise.all([left.read(x, 0, CHUNK), right.read(y, 0, CHUNK)]);
      if (l.bytesRead !== r.bytesRead) return false;
      if (l.bytesRead === 0) return true;
      if (!x.subarray(0, l.bytesRead).equals(y.subarray(0, r.bytesRead))) return false;
    }
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
}

async function unusableIcon(
  root: string,
  file: string,
  link: boolean,
): Promise<string | undefined> {
  const info = await stat(file).catch(() => undefined);
  if (info === undefined) {
    return readlink(file).then(
      (to) => path.resolve(root, to),
      () => file,
    );
  }
  if (!info.isFile()) return file;
  if (!link) return undefined;
  const [base, target] = await Promise.all([realpath(root), realpath(file)]);
  return target.startsWith(base + path.sep) ? undefined : target;
}

export async function syncProject(source: string, target: string, top = true): Promise<void> {
  await mkdir(target, { recursive: true });
  const wanted = new Set<string>();
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name.toLowerCase())) continue;
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    const unusable =
      top && looksLikeFavicon(entry.name)
        ? await unusableIcon(source, from, entry.isSymbolicLink())
        : undefined;
    if (unusable !== undefined) {
      wanted.add(entry.name);
      const existing = await lstat(to).catch(() => undefined);
      if (existing?.isSymbolicLink() && (await readlink(to)) === unusable) continue;
      if (existing !== undefined) await rm(to, { recursive: true, force: true });
      await symlink(unusable, to);
      continue;
    }
    const info = await stat(from).catch(() => undefined);
    if (info === undefined) continue;
    if (info.isDirectory()) {
      if (entry.isSymbolicLink() || (await isBuildOutput(from))) continue;
      wanted.add(entry.name);
      const existing = await lstat(to).catch(() => undefined);
      if (existing !== undefined && !existing.isDirectory())
        await rm(to, { recursive: true, force: true });
      await syncProject(from, to, false);
      continue;
    }
    if (!info.isFile()) continue;
    wanted.add(entry.name);
    const existing = await lstat(to).catch(() => undefined);
    if (existing?.isFile() && existing.size === info.size && (await sameBytes(from, to))) continue;
    if (existing !== undefined) await rm(to, { recursive: true, force: true });
    await copyFile(from, to);
    await utimes(to, info.atime, info.mtime);
  }
  for (const name of await readdir(target)) {
    if (name === ".hatchmark" || wanted.has(name)) continue;
    await rm(path.join(target, name), { recursive: true, force: true });
  }
}
