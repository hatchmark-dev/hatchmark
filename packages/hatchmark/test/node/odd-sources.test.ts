import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, writeProject } from "./fixture.js";

const away: string[] = [];
afterAll(async () => {
  await removeProjects();
  for (const dir of away.splice(0)) await rm(dir, { recursive: true, force: true });
});

const STEP_MS = 10_000;

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still running after ${STEP_MS} ms`)), STEP_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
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
  return JSON.parse(stdout).diagnostics as { code: string; pointer?: string }[];
}

async function project(kind: "source" | "companion", make: (file: string) => Promise<void>) {
  const source =
    kind === "source"
      ? { type: "csv", path: "data/orders.csv" }
      : { type: "duckdb", path: "data/shop.duckdb", table: "orders" };
  const fixture = await writeProject({
    "hatchmark.yaml": { ...PROJECT_DEFAULTS, name: "Odd", sources: { orders: source } },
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
  const file = path.join(
    fixture.root,
    "data",
    kind === "source" ? "orders.csv" : "shop.duckdb.wal",
  );
  await rm(file, { force: true });
  await make(file);
  return fixture.root;
}

const outside = async (file: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-away-"));
  away.push(dir);
  await writeFile(path.join(dir, "shop.duckdb.wal"), "");
  await symlink(path.join(dir, "shop.duckdb.wal"), file);
};
const folder = async (file: string) => {
  await mkdir(file);
};
const device = async (file: string) => {
  await symlink("/dev/zero", file);
};

describe.skipIf(process.platform === "win32")(
  "a source or companion that is not a regular file inside the project",
  { timeout: 60_000 },
  () => {
    it("is refused by check as a companion linked outside the project", async () => {
      const root = await project("companion", outside);
      const diagnostics = await bounded(cli(["check", "--json"], root));
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ code: "HM2074", pointer: "/sources/orders/path" }),
      );
    });

    it.each([
      ["a companion linked outside the project", "companion", outside, "HM2074"],
      ["a folder as a companion", "companion", folder, "HM2010"],
      ["a device as a source", "source", device, "HM2074"],
      ["a device as a companion", "companion", device, "HM2074"],
    ] as const)("refuses %s in check and a cached build", async (_, kind, make, code) => {
      const root = await project(kind, make);
      const checked = await bounded(cli(["check", "--json"], root));
      expect(checked.map((d) => d.code)).toContain(code);
      const built = await bounded(cli(["build", "--json", "--out", path.join(root, "dist")], root));
      expect(built.map((d) => d.code)).toContain(code);
    });
  },
);
