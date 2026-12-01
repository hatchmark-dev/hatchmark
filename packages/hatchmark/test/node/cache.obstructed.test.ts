import { appendFile, chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build, cliJson, example, removeCacheRoots } from "./cache.fixture.js";

afterAll(removeCacheRoots);

describe("build cache", { timeout: 90_000 }, () => {
  const extra = [".hatchmark", "cache", "cache/v1", "cache/v1/q", "cache/v1/h", "tmp"].flatMap(
    (under) => (["0300", "file"] as const).map((how) => [under, how] as const),
  );
  it.each(extra)(
    "with .hatchmark/%s as %s, build and explain succeed and match --no-cache",
    async (under, how) => {
      const root = await example();
      await build(root, true);
      await appendFile(
        path.join(root, "data", "orders.csv"),
        "999999,2026-11-03T10:00:00Z,C00001,Canada,Americas,Direct,Home,paid,10.00\n",
      );
      const dir = path.join(
        root,
        ...(under === ".hatchmark" ? [under] : [".hatchmark", ...under.split("/")]),
      );
      await mkdir(dir, { recursive: true });
      if (how === "file") {
        await rm(dir, { recursive: true, force: true });
        await writeFile(dir, "x");
      } else {
        await chmod(dir, 0o300);
      }
      try {
        const oracle = await build(root, false);
        const cached = await build(root, true);
        expect(cached.code).toBe(0);
        expect(cached.files).toEqual(oracle.files);
        expect(cached.report.cache?.enabled).toBe(false);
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
        if (how !== "file") await chmod(dir, 0o755);
      }
    },
  );
});
