import { describe, expect, it } from "vitest";
import { assignShards } from "./test-shards.ts";

describe("assignShards", () => {
  const paths = Array.from({ length: 23 }, (_, i) => `test/file-${i}.test.ts`);
  const durations = Object.fromEntries(paths.map((path, i) => [path, (i * 7919) % 1000]));

  it("puts every file in exactly one shard", () => {
    for (const count of [1, 2, 3, 4, 7, 30]) {
      const shards = assignShards(paths, durations, count);
      expect(shards).toHaveLength(count);
      expect(shards.flat().sort()).toEqual([...paths].sort());
    }
  });

  it("gives every shard the same assignment whatever order the files arrive in", () => {
    expect(assignShards([...paths].reverse(), durations, 4)).toEqual(
      assignShards(paths, durations, 4),
    );
  });

  it("keeps the heaviest shard within one file of the lightest", () => {
    const load = (shard: string[]) => shard.reduce((sum, path) => sum + (durations[path] ?? 0), 0);
    const loads = assignShards(paths, durations, 4).map(load);
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(
      Math.max(...Object.values(durations)),
    );
  });

  it("spreads files with no recorded duration across shards", () => {
    const shards = assignShards(["a.test.ts", "b.test.ts", "c.test.ts"], {}, 3);
    expect(shards.map((shard) => shard.length)).toEqual([1, 1, 1]);
  });
});
