import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build, cliJson, editJson, example, removeCacheRoots } from "./cache.fixture.js";

afterAll(removeCacheRoots);

describe("build cache", { timeout: 90_000 }, () => {
  const edits: [string, (root: string) => Promise<void>][] = [
    [
      "week anchor",
      (root) =>
        editJson(root, "hatchmark.yaml", (c) => ({
          ...c,
          anchors: { ...c.anchors, week: "monday" },
        })),
    ],
    [
      "source timezone",
      (root) =>
        editJson(root, "hatchmark.yaml", (c) => {
          c.sources.orders.timezone = "Asia/Tokyo";
          return c;
        }),
    ],
    [
      "freshness lag",
      (root) =>
        editJson(root, "hatchmark.yaml", (c) => {
          c.sources.orders.freshness = { lag: { days: 40 } };
          return c;
        }),
    ],
    [
      "freshness through",
      (root) =>
        editJson(root, "hatchmark.yaml", (c) => {
          c.sources.orders.freshness = { through: "2025-06-30" };
          return c;
        }),
    ],
    [
      "csv delimiter",
      async (root) => {
        const file = path.join(root, "data", "orders.csv");
        await writeFile(file, (await readFile(file, "utf8")).replaceAll(",", ";"));
        await editJson(root, "hatchmark.yaml", (c) => {
          c.sources.orders.delimiter = ";";
          return c;
        });
      },
    ],
    [
      "data symlink retargeted",
      async (root) => {
        const file = path.join(root, "data", "orders.csv");
        const text = await readFile(file, "utf8");
        await writeFile(path.join(root, "data", "b.csv"), text.replaceAll(",paid,", ",void,"));
        await rm(file);
        await symlink("b.csv", file);
      },
    ],
  ];
  it.each(edits)("matches --no-cache after a change to %s", async (_, edit) => {
    const root = await example();
    const file = path.join(root, "data", "orders.csv");
    await writeFile(path.join(root, "data", "a.csv"), await readFile(file));
    await rm(file);
    await symlink("a.csv", file);
    await build(root, true);
    await edit(root);
    const cached = await build(root, true);
    expect(cached.code).toBe(0);
    expect(cached.report.cache?.hits).toBe(0);
    expect(cached.files).toEqual((await build(root, false)).files);
  });

  it("builds and explains when .hatchmark/tmp is inaccessible", async () => {
    const root = await example();
    const tmp = path.join(root, ".hatchmark", "tmp");
    await mkdir(tmp, { recursive: true });
    await chmod(tmp, 0o000);
    try {
      const oracle = await build(root, false);
      const cached = await build(root, true);
      expect(cached.code).toBe(0);
      expect(cached.files).toEqual(oracle.files);
      const explained = await cliJson([
        "explain",
        "--cwd",
        root,
        "--dashboard",
        "sales",
        "--block",
        "revenue",
      ]);
      expect(explained.code).toBe(0);
    } finally {
      await chmod(tmp, 0o755);
    }
  });

  it.each(["q", "h"])(
    "with one %s entry file at mode 000, build and explain succeed and match --no-cache",
    async (kind) => {
      const root = await example();
      await build(root, true);
      const dir = path.join(root, ".hatchmark", "cache", "v1", kind);
      const entry = path.join(dir, (await readdir(dir)).find((n) => n.endsWith(".parquet")) ?? "");
      await chmod(entry, 0o000);
      try {
        const oracle = await build(root, false);
        const cached = await build(root, true);
        expect(cached.code).toBe(0);
        expect(cached.files).toEqual(oracle.files);
        const explained = await cliJson([
          "explain",
          "--cwd",
          root,
          "--dashboard",
          "sales",
          "--block",
          "revenue",
        ]);
        expect(explained.code).toBe(0);
      } finally {
        await chmod(entry, 0o644).catch(() => {});
      }
    },
  );

  it.each([0o000, 0o555])(
    "with an empty .hatchmark at mode %o, a first build succeeds and matches --no-cache",
    async (mode) => {
      const root = await example();
      const dir = path.join(root, ".hatchmark");
      await mkdir(dir);
      await chmod(dir, mode);
      try {
        const oracle = await build(root, false);
        const cached = await build(root, true);
        expect(cached.code).toBe(0);
        expect(cached.files).toEqual(oracle.files);
        expect(cached.report.cache?.enabled).toBe(false);
      } finally {
        await chmod(dir, 0o755);
      }
    },
  );
});
