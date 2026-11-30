import { describe, expect, it } from "vitest";
import { assignShards, parseDurations } from "./test-shards.ts";

const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, i) =>
        permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
      );

describe("assignShards", () => {
  const paths = Array.from({ length: 23 }, (_, i) => `test/file-${i}.test.ts`);
  const durations = Object.fromEntries(paths.map((path, i) => [path, 1 + ((i * 7919) % 1000)]));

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

  it("weighs unusable durations as unknown, whatever order the files arrive in", () => {
    const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts", "f.test.ts"];
    const bad = {
      "a.test.ts": 1,
      "b.test.ts": "oops",
      "c.test.ts": 10,
      "d.test.ts": null,
      "e.test.ts": -5,
      "f.test.ts": 0,
    };
    const expected = assignShards(files, { "a.test.ts": 1, "c.test.ts": 10 }, 3);
    for (const order of permutations(files)) expect(assignShards(order, bad, 3)).toEqual(expected);
  });

  it("still fills every shard when every duration is zero", () => {
    const zeros = Object.fromEntries(paths.map((path) => [path, 0]));
    for (const shard of assignShards(paths, zeros, 4)) expect(shard.length).toBeGreaterThan(0);
  });

  it("ignores inherited keys such as __proto__ or constructor", () => {
    expect(assignShards(["constructor", "toString"], {}, 2)).toEqual([
      ["constructor"],
      ["toString"],
    ]);
  });
});

describe("parseDurations", () => {
  it("falls back to no durations for blank, malformed or non-object input", () => {
    for (const text of ["", "{", "null", "[1, 2]", '"text"', "42"]) {
      expect(parseDurations(text)).toEqual({});
    }
  });

  it("keeps a well-formed map", () => {
    expect(parseDurations('{"a.test.ts": 12}')).toEqual({ "a.test.ts": 12 });
  });
});
