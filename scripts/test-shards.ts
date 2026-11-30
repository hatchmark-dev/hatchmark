import { readFileSync } from "node:fs";
import type { TestSpecification } from "vitest/node";
import { BaseSequencer } from "vitest/node";

export type Durations = Record<string, unknown>;

const UNKNOWN_DURATION_MS = 1000;

export function weightOf(durations: Durations, path: string): number {
  const ms = Object.hasOwn(durations, path) ? durations[path] : undefined;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : UNKNOWN_DURATION_MS;
}

export function assignShards(paths: string[], durations: Durations, count: number): string[][] {
  const weighted = paths
    .map((path) => ({ path, ms: weightOf(durations, path) }))
    .sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ ms: 0, paths: [] as string[] }));
  for (const file of weighted) {
    const lightest = shards.reduce((min, shard) => (shard.ms < min.ms ? shard : min));
    lightest.ms += file.ms;
    lightest.paths.push(file.path);
  }
  return shards.map((shard) => shard.paths);
}

export function parseDurations(text: string): Durations {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Durations)
    : {};
}

function readDurations(): Durations {
  try {
    return parseDurations(readFileSync(new URL("test-durations.json", import.meta.url), "utf8"));
  } catch {
    return {};
  }
}

const durations = readDurations();

export class DurationSequencer extends BaseSequencer {
  private relative(spec: TestSpecification): string {
    return spec.moduleId.slice(this.ctx.config.root.length + 1);
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const paths = files.map((spec) => this.relative(spec));
    const mine = new Set(assignShards(paths, durations, count)[index - 1]);
    return files.filter((spec) => mine.has(this.relative(spec)));
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const ms = (spec: TestSpecification) => weightOf(durations, this.relative(spec));
    return [...files].sort((a, b) => ms(b) - ms(a));
  }
}
