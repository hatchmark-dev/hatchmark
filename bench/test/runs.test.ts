import { describe, expect, it } from "vitest";
import { collectRuns, mismatch } from "../src/runs.ts";

describe("collectRuns", () => {
  const collect = (flags: boolean[], warmups: number, wanted: number, maxAttempts = 10) => {
    const calls: { index: number; warmup: boolean }[] = [];
    let next = 0;
    return collectRuns({
      wanted,
      warmups,
      maxAttempts,
      counts: (sample: { flagged: boolean }) => !sample.flagged,
      attempt: async (index, warmup) => {
        calls.push({ index, warmup });
        return { flagged: warmup ? false : (flags[next++] ?? false) };
      },
    }).then((samples) => ({ samples, calls }));
  };

  it("runs no warm-up when asked for none", async () => {
    const { calls } = await collect([], 0, 2);
    expect(calls).toEqual([
      { index: 0, warmup: false },
      { index: 1, warmup: false },
    ]);
  });

  it("keeps going until enough runs count, and stops at the attempt limit", async () => {
    expect((await collect([true, false, true, false], 1, 2)).calls).toHaveLength(5);
    expect((await collect([true, true, true, true], 0, 2, 3)).calls).toHaveLength(3);
  });
});

describe("mismatch", () => {
  it("accepts a new file and identical conditions, and explains a difference", () => {
    expect(mismatch(undefined, { a: 1 })).toBeNull();
    expect(mismatch({ a: 1, b: [2] }, { a: 1, b: [2] })).toBeNull();
    expect(mismatch({ profile: "phone" }, { profile: "desktop" })).toContain("desktop");
  });
});
