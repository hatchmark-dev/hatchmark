import { readFileSync } from "node:fs";
import type { TestSpecification } from "vitest/node";
import { BaseSequencer } from "vitest/node";

export type Durations = Record<string, number>;

const UNKNOWN_DURATION_MS = 1000;

export function assignShards(paths: string[], durations: Durations, count: number): string[][] {
  const weighted = paths
    .map((path) => ({ path, ms: durations[path] ?? UNKNOWN_DURATION_MS }))
    .sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ ms: 0, paths: [] as string[] }));
  for (const file of weighted) {
    const lightest = shards.reduce((min, shard) => (shard.ms < min.ms ? shard : min));
    lightest.ms += file.ms;
    lightest.paths.push(file.path);
  }
  return shards.map((shard) => shard.paths);
}

const durations: Durations = JSON.parse(
  readFileSync(new URL("test-durations.json", import.meta.url), "utf8"),
);

export class DurationSequencer extends BaseSequencer {
  private relative(spec: TestSpecification): string {
    return spec.moduleId.slice(this.ctx.config.root.length + 1);
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const mine = new Set(
      assignShards(
        files.map((spec) => this.relative(spec)),
        durations,
        count,
      )[index - 1],
    );
    return files.filter((spec) => mine.has(this.relative(spec)));
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const ms = (spec: TestSpecification) => durations[this.relative(spec)] ?? UNKNOWN_DURATION_MS;
    return [...files].sort((a, b) => ms(b) - ms(a));
  }
}
