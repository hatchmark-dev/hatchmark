import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import type * as fs from "node:fs/promises";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createCachedExecutor,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, writeProject } from "./fixture.js";

const swap: { file?: string; replace?: () => Promise<void> } = {};

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof fs>();
  return {
    ...real,
    stat: async (...args: Parameters<typeof fs.stat>) => {
      const result = await real.stat(...args);
      if (swap.file !== undefined && args[0] === swap.file) {
        const replace = swap.replace;
        delete swap.file;
        delete swap.replace;
        await replace?.();
      }
      return result;
    },
  };
});

afterAll(async () => {
  await removeProjects();
});

const STEP_MS = 10_000;

function mkfifoWorks(): boolean {
  try {
    execFileSync("mkfifo", ["--help"], { stdio: "ignore" });
  } catch (error) {
    return (error as { code?: string }).code !== "ENOENT";
  }
  return true;
}

async function bounded<T>(work: Promise<T>, fifo: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), STEP_MS);
  });
  const done = await Promise.race([work, late]);
  clearTimeout(timer);
  if (done !== "late") return done;
  for (let i = 0; i < 20; i++) {
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {}
  }
  await work.catch(() => undefined);
  throw new Error(`still running after ${STEP_MS} ms`);
}

async function run(readOnly: boolean) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Swap",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "metrics/total.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "count",
      time: "ordered_at",
    }),
    "dashboards/probe.yaml": {
      title: "Probe",
      period: { asOf: "2026-02-28", range: "all_time", compare: "none" },
      blocks: [{ type: "kpi", metric: "total" }],
    },
  });
  const root = fixture.root;
  const file = path.join(root, "data", "orders.csv");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "ordered_at,amount\n2026-01-15,1\n");
  const { project } = await loadProject(nodeProjectHost(root, {}));
  const config = project?.config.spec;
  if (project === undefined || config === undefined) throw new Error("no project");
  swap.file = file;
  swap.replace = async () => {
    await rm(file);
    execFileSync("mkfifo", [file]);
  };
  const executor = await createCachedExecutor({
    root,
    config,
    createInner: (at, _, state, snapshot) =>
      createDuckDbExecutor({ root: at, config, state, snapshot }),
    readOnly,
  });
  try {
    const out = await bounded(runDashboard(project, "probe", executor), file);
    return { swapped: swap.file === undefined, codes: out.diagnostics.map((d) => d.code) };
  } finally {
    await executor.close();
  }
}

describe.skipIf(process.platform === "win32" || !mkfifoWorks())(
  "a named pipe swapped in after the cache checks a source",
  { timeout: 60_000 },
  () => {
    it.each([
      ["a cached build", false],
      ["a read-only cached query", true],
    ] as const)("is refused by %s", async (_, readOnly) => {
      const { swapped, codes } = await run(readOnly);
      expect(swapped).toBe(true);
      expect(codes.some((code) => code === "HM2010" || code === "HM2074")).toBe(true);
    });
  },
);
