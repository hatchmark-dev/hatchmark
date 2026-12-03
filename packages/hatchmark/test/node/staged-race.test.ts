import type * as fs from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { stagedSources } from "../../src/node/staged.js";

const swaps: { before?: () => Promise<void>; after?: () => Promise<void> } = {};

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof fs>();
  return {
    ...real,
    open: async (...args: Parameters<typeof fs.open>) => {
      const { before, after } = swaps;
      delete swaps.before;
      delete swaps.after;
      await before?.();
      const handle = await real.open(...args);
      await after?.();
      return handle;
    },
  };
});

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function linksWork(): Promise<boolean> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-links-probe-"));
  try {
    await writeFile(path.join(dir, "file"), "");
    await symlink("file", path.join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function setup(level: "file" | "folder") {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "hatchmark-race-")));
  dirs.push(base);
  const root = path.join(base, "project");
  const away = path.join(base, "away");
  await mkdir(path.join(root, "vault"), { recursive: true });
  await mkdir(away);
  await writeFile(path.join(root, "vault", "orders.csv"), "id\ninside\n");
  await writeFile(path.join(away, "orders.csv"), "id\noutside\n");
  const link = level === "file" ? path.join(root, "data", "orders.csv") : path.join(root, "data");
  const [inside, outside] =
    level === "file"
      ? [path.join(root, "vault", "orders.csv"), path.join(away, "orders.csv")]
      : [path.join(root, "vault"), away];
  if (level === "file") await mkdir(path.join(root, "data"));
  await symlink(inside, link);
  const point = (target: string) => async () => {
    await symlink(target, `${link}.next`);
    await rename(`${link}.next`, link);
  };
  const staged = stagedSources(path.join(base, "staged"));
  const copy = () =>
    staged.copy(
      root,
      { type: "csv", path: "data/orders.csv" },
      path.join(root, "data", "orders.csv"),
    );
  return { staged, copy, toInside: point(inside), toOutside: point(outside) };
}

describe.skipIf(!(await linksWork()))("a staged copy of a link swapped while it is read", () => {
  it.each(["file", "folder"] as const)(
    "refuses a %s link swapped outside right after it opened",
    async (level) => {
      const p = await setup(level);
      try {
        swaps.after = p.toOutside;
        await expect(p.copy()).rejects.toMatchObject({ code: "HM2074" });
        expect(p.staged.copies).toBe(0);
      } finally {
        await p.staged.close();
      }
    },
  );

  it.each(["file", "folder"] as const)(
    "copies the inside file, never the outside one, when a %s link opened outside and swapped back",
    async (level) => {
      const p = await setup(level);
      try {
        swaps.before = p.toOutside;
        swaps.after = p.toInside;
        const copy = await p.copy();
        expect(await readFile(copy, "utf8")).toBe("id\ninside\n");
      } finally {
        await p.staged.close();
      }
    },
  );
});
