import type { BrowserContext, Page } from "playwright";
import type { Visual } from "./probe.ts";

export interface Dataset {
  rows: number;
  sha256: string;
  amountTotal: number;
}

export interface Artifact {
  dataset: string;
  spec: string;
  build: string;
  output: string | null;
}

export interface BenchContext {
  root: string;
  work: string;
  dataFile: string;
  dataset: Dataset;
  log(line: string): void;
}

export interface Session {
  url: string;
  authenticate?(context: BrowserContext): Promise<void>;
  serverQueries?(): Promise<number>;
  close(): Promise<void>;
}

export interface Target {
  name: string;
  version(ctx: BenchContext): string;
  visuals: Visual[];
  setup(ctx: BenchContext): Promise<void>;
  verify(ctx: BenchContext): Promise<void>;
  artifact(ctx: BenchContext): Promise<Artifact>;
  build?(ctx: BenchContext): Promise<number>;
  start(ctx: BenchContext): Promise<Session>;
  prepareInteraction(page: Page): Promise<void>;
  commitInteraction(page: Page): Promise<void>;
  teardown?(ctx: BenchContext): Promise<void>;
}
