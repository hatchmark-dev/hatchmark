import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build as buildCommand } from "../../src/cli/commands/build.js";
import { runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { fromYaml, toYaml } from "../yaml.js";
import { build, example, removeCacheRoots, roots } from "./cache.fixture.js";

afterAll(removeCacheRoots);

describe("build cache", { timeout: 90_000 }, () => {
  const digitRounds = process.env.HM_SWEEP === "full" ? 40 : 3;
  const builds = 1 + 2 * digitRounds;
  it("matches --no-cache after random same-size, same-mtime digit edits (HM_SWEEP=full for 40)", {
    timeout: builds * 30_000,
  }, async () => {
    const root = await example();
    const file = path.join(root, "data", "orders.csv");
    let seed = 49;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    await build(root, true);
    for (let round = 0; round < digitRounds; round++) {
      const text = await readFile(file, "utf8");
      const lines = text.split("\n");
      const at = 1 + Math.floor(random() * (lines.length - 2));
      const line = lines[at] ?? "";
      const digits = [...line.matchAll(/\d/g)].map((m) => m.index);
      const pos = digits[Math.floor(random() * digits.length)] ?? 0;
      const digit = String((Number(line[pos]) + 1 + Math.floor(random() * 9)) % 10);
      lines[at] = line.slice(0, pos) + digit + line.slice(pos + 1);
      await utimes(file, 1_790_000_000, 1_790_000_000);
      await writeFile(file, lines.join("\n"));
      await utimes(file, 1_790_000_000, 1_790_000_000);
      const oracle = await build(root, false);
      const cached = await build(root, true);
      expect(cached.code, `round ${round}`).toBe(oracle.code);
      expect(cached.files, `round ${round}: line ${at} column ${pos}`).toEqual(oracle.files);
      if (cached.code === 0) expect(cached.report.cache?.hits).toBe(0);
    }
  });

  it("never caches raw SQL metrics, which can read the clock or files no key covers", async () => {
    const root = await example();
    await writeFile(path.join(root, "data", "adjustment.csv"), "adjustment\n7\n");
    const file = path.join(root, "metrics", "orders.yaml");
    const { aggregate: _, column: __, ...metric } = fromYaml(await readFile(file, "utf8"));
    const adjustment = path.join(root, "data", "adjustment.csv").replaceAll("'", "''");
    await writeFile(
      file,
      toYaml({
        ...metric,
        type: "sql",
        additive: false,
        sql: `count(*) * 0 + (SELECT sum(adjustment) FROM read_csv_auto('${adjustment}'))`,
      }),
    );
    const cold = await build(root, true);
    expect(cold.code).toBe(0);
    await writeFile(path.join(root, "data", "adjustment.csv"), "adjustment\n9\n");
    const oracle = await build(root, false);
    expect(oracle.files).not.toEqual(cold.files);
    const warm = await build(root, true);
    expect(warm.files).toEqual(oracle.files);
    expect(warm.report.cache?.misses).toBeGreaterThan(0);
    expect(warm.report.cache?.hits).toBeGreaterThan(0);
  });

  it("still builds when the cache directory is read-only", async () => {
    const root = await example();
    await build(root, true);
    const q = path.join(root, ".hatchmark", "cache", "v1", "q");
    await appendFile(
      path.join(root, "data", "orders.csv"),
      "999999,2026-11-03T10:00:00Z,C00001,Canada,Americas,Direct,Home,paid,10.00\n",
    );
    await chmod(q, 0o555);
    try {
      const oracle = await build(root, false);
      const cached = await build(root, true);
      expect(cached.code).toBe(0);
      expect(cached.files).toEqual(oracle.files);
    } finally {
      await chmod(q, 0o755);
    }
  });

  it("stores what DuckDB read even when the data changes and changes back mid-build", async () => {
    const root = await example();
    const file = path.join(root, "data", "orders.csv");
    const original = await readFile(file, "utf8");
    const other = original.replaceAll(",paid,", ",void,");
    let swapped = false;
    const io = {
      stdout: () => {},
      stderr: () => {},
      cwd: "/",
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    };
    const result = await buildCommand(
      { io, root, mode: "json", color: false, quiet: false },
      { out: path.join(root, "out-aba") },
      {
        runDashboard,
        createExecutor: async (options) => {
          const inner = await createDuckDbExecutor(options);
          return {
            ...inner,
            async execute(query, context) {
              if (!swapped) {
                swapped = true;
                await writeFile(file, other);
              }
              return inner.execute(query, context);
            },
            async close() {
              await writeFile(file, original);
              await inner.close();
            },
          };
        },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(swapped).toBe(true);
    expect(await readFile(file, "utf8")).toBe(original);
    const warm = await build(root, true);
    expect(warm.report.cache?.misses).toBe(0);
    expect(warm.files).toEqual((await build(root, false)).files);
  });

  it("never writes or sweeps through a symbolic link anywhere under .hatchmark", async () => {
    for (const under of ["cache/v1/q", "cache/v1/h", "cache/v1", "tmp"]) {
      const root = await example();
      const victim = await mkdtemp(path.join(tmpdir(), "hatchmark-cache-victim-"));
      roots.push(victim);
      await writeFile(path.join(victim, "precious.parquet"), "not a cache entry\n");
      const link = path.join(root, ".hatchmark", ...under.split("/"));
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(victim, link);
      const oracle = await build(root, false);
      const linked = await build(root, true);
      expect(linked.report.cache, under).toMatchObject({ enabled: false });
      expect(linked.files).toEqual(oracle.files);
      expect(await readdir(victim), under).toEqual(["precious.parquet"]);
    }
  });
});
