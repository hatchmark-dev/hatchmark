import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadStripe, syncStripe } from "../../src/node/stripe.js";
import { type DatabaseSource, loadProject } from "../../src/spec/index.js";
import { serveAccount, simulate } from "./stripe-sim.js";

vi.setConfig({ testTimeout: 300_000 });

const EXAMPLE = fileURLToPath(new URL("../../../../examples/stripe-saas/", import.meta.url));
const KEY = "rk_test_exampleKey0123456789";
const UPDATE = process.env.HATCHMARK_UPDATE_EXAMPLE === "1";

const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.splice(0)) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const temp = async (prefix: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

/** The account the example's data/ is synced from. */
const account = () =>
  simulate({
    customers: 360,
    seed: 2026,
    cancel: 0.012,
    change: 0.05,
    growing: true,
    start: Date.UTC(2025, 0, 1) / 1000,
    end: Date.UTC(2026, 10, 30) / 1000,
  });

async function built(root: string, env: Record<string, string>) {
  const { project } = await loadProject(nodeProjectHost(root, env));
  const config = project?.config.spec;
  if (project === undefined || config === undefined) throw new Error("invalid project");
  const databases = createDatabaseStore({ root, env });
  const executor = await createDuckDbExecutor({ root, config, databases });
  try {
    return await runDashboard(project, "revenue", executor);
  } finally {
    await executor.close();
    await databases.close();
  }
}

describe("the Stripe SaaS example", () => {
  it("holds the tables its stripe sources sync, and builds the same page from Stripe as from them", async () => {
    const acct = account();
    const fake = await serveAccount(acct);
    closers.push(fake.close);
    const live = parse(await readFile(path.join(EXAMPLE, "stripe.yaml"), "utf8")) as {
      sources: Record<string, Extract<DatabaseSource, { type: "stripe" }>>;
    };
    const state = await temp("hatchmark-stripe-example-state-");
    const out = UPDATE ? path.join(EXAMPLE, "data") : await temp("hatchmark-stripe-example-data-");
    const base = {
      key: KEY,
      env: {},
      state,
      now: () => fake.at,
      rate: 10_000,
      sleep: async () => {},
    };
    for (const [name, declared] of Object.entries(live.sources)) {
      const source = { ...declared, host: fake.origin };
      await syncStripe({ ...base, name, source });
      const file = path.join(out, `${name}.parquet`);
      const instance = await DuckDBInstance.create(":memory:");
      const connection = await instance.connect();
      try {
        await connection.run("SET TimeZone = 'UTC'");
        await loadStripe(connection, {
          ...base,
          name,
          source,
          rows: false,
          statement: source.query,
          writable: file,
        });
        await connection.run(
          `COPY (SELECT * FROM hm_stripe ORDER BY ALL) TO '${file}' (FORMAT parquet, COMPRESSION zstd, USE_TMP_FILE false)`,
        );
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
      if (!UPDATE) {
        const check = await DuckDBInstance.create(":memory:");
        const c = await check.connect();
        try {
          const committed = `read_parquet('${path.join(EXAMPLE, "data", `${name}.parquet`)}')`;
          const fresh = `read_parquet('${file}')`;
          for (const [a, b] of [
            [committed, fresh],
            [fresh, committed],
          ]) {
            const rows = await c.runAndReadAll(
              `SELECT count(*) FROM (SELECT * FROM ${a} EXCEPT ALL SELECT * FROM ${b})`,
            );
            expect(
              Number(rows.getRows()[0]?.[0]),
              `${name}: run with HATCHMARK_UPDATE_EXAMPLE=1`,
            ).toBe(0);
          }
        } finally {
          c.closeSync();
          check.closeSync();
        }
      }
    }
    const fromFiles = await built(EXAMPLE, {});
    expect(fromFiles.diagnostics.filter((d) => d.severity !== "note")).toEqual([]);
    const copy = await temp("hatchmark-stripe-example-project-");
    await cp(EXAMPLE, copy, { recursive: true });
    const config = parse(await readFile(path.join(copy, "hatchmark.yaml"), "utf8")) as Record<
      string,
      unknown
    >;
    config.sources = Object.fromEntries(
      Object.entries(live.sources).map(([name, s]) => [
        name,
        { ...s, host: fake.origin, freshness: { through: "2026-11-29" } },
      ]),
    );
    await writeFile(path.join(copy, "hatchmark.yaml"), stringify(config));
    const fromStripe = await built(copy, { STRIPE_API_KEY: KEY });
    expect(fromStripe.diagnostics.filter((d) => d.severity !== "note")).toEqual([]);
    expect(fromStripe.data?.blocks).toEqual(fromFiles.data?.blocks);
  });
});
