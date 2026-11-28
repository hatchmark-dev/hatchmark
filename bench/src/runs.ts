import { isDeepStrictEqual } from "node:util";

export interface CollectOptions<T> {
  wanted: number;
  warmups: number;
  maxAttempts: number;
  attempt(index: number, warmup: boolean): Promise<T>;
  counts(sample: T): boolean;
}

export async function collectRuns<T>(options: CollectOptions<T>): Promise<T[]> {
  const samples: T[] = [];
  let counted = 0;
  for (let i = 0; i < options.warmups; i++) samples.push(await options.attempt(i, true));
  for (let i = 0; counted < options.wanted && i < options.maxAttempts; i++) {
    const sample = await options.attempt(options.warmups + i, false);
    samples.push(sample);
    if (options.counts(sample)) counted++;
  }
  return samples;
}

export function mismatch(recorded: unknown, current: unknown): string | null {
  if (recorded === undefined || isDeepStrictEqual(recorded, current)) return null;
  return `recorded: ${JSON.stringify(recorded)}\nnow:      ${JSON.stringify(current)}`;
}
