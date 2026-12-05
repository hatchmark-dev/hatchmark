import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { nodeMcpHost } from "../../src/node/mcp.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, writeProject } from "./fixture.js";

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

async function cli(argv: string[], cwd: string) {
  let stdout = "";
  await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return (JSON.parse(stdout).diagnostics as { code: string }[]).map((d) => d.code);
}

async function project(kind: "source" | "companion") {
  const source =
    kind === "source"
      ? { type: "csv", path: "data/orders.csv" }
      : { type: "duckdb", path: "data/shop.duckdb", table: "orders" };
  const fixture = await writeProject({
    "hatchmark.yaml": { ...PROJECT_DEFAULTS, name: "Pipe", sources: { orders: source } },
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
  await mkdir(path.join(fixture.root, "data"), { recursive: true });
  if (kind === "companion") {
    const instance = await DuckDBInstance.create(path.join(fixture.root, "data", "shop.duckdb"));
    const connection = await instance.connect();
    await connection.run(
      "CREATE TABLE orders AS SELECT DATE '2026-01-15' AS ordered_at, 1 AS amount",
    );
    connection.closeSync();
    instance.closeSync();
  }
  const fifo = path.join(
    fixture.root,
    "data",
    kind === "source" ? "orders.csv" : "shop.duckdb.wal",
  );
  await rm(fifo, { force: true });
  execFileSync("mkfifo", [fifo]);
  return { root: fixture.root, fifo };
}

describe.skipIf(process.platform === "win32" || !mkfifoWorks())(
  "a named pipe where a source or its companion should be",
  { timeout: 60_000 },
  () => {
    it.each(["source", "companion"] as const)("is refused by check as a %s", async (kind) => {
      const p = await project(kind);
      expect(await bounded(cli(["check", "--json"], p.root), p.fifo)).toContain("HM2010");
    });

    it.each(["source", "companion"] as const)(
      "is refused by a cached build as a %s",
      async (kind) => {
        const p = await project(kind);
        const codes = await bounded(
          cli(["build", "--json", "--out", path.join(p.root, "dist")], p.root),
          p.fifo,
        );
        expect(codes).toContain("HM2010");
      },
    );

    it.each(["source", "companion"] as const)("is refused by query as a %s", async (kind) => {
      const p = await project(kind);
      expect(await bounded(cli(["query", "total", "--json"], p.root), p.fifo)).toContain("HM2010");
    });

    it.each(["source", "companion"] as const)("is refused by MCP answer as a %s", async (kind) => {
      const p = await project(kind);
      const answer = await bounded(
        nodeMcpHost(p.root, {}).session((s) => s.answer({ metrics: ["total"] })),
        p.fifo,
      );
      expect(JSON.stringify(answer)).toContain("HM2010");
    });
  },
);
