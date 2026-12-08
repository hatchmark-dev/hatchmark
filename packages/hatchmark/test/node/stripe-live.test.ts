import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadStripe, syncStripe } from "../../src/node/stripe.js";
import { type DatabaseSource, STRIPE_TABLES } from "../../src/spec/index.js";

vi.setConfig({ testTimeout: 900_000 });

const KEY = process.env.STRIPE_LIVE_TEST_KEY ?? "";
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const source = { type: "stripe", env: "STRIPE_LIVE_TEST_KEY" } as Extract<
  DatabaseSource,
  { type: "stripe" }
>;

describe.runIf(KEY.startsWith("sk_test_") || KEY.startsWith("rk_test_"))(
  "stripe test-mode account",
  () => {
    it("syncs, syncs again incrementally, and reads every table", async () => {
      const state = await mkdtemp(path.join(tmpdir(), "hatchmark-stripe-live-"));
      roots.push(state);
      const options = { name: "live", source, key: KEY, env: {}, state };
      const t0 = Date.now();
      const file = await syncStripe(options);
      const first = Date.now() - t0;
      const t1 = Date.now();
      await syncStripe(options);
      const second = Date.now() - t1;
      for (const f of await readdir(path.dirname(file))) {
        const bytes = await readFile(path.join(path.dirname(file), f));
        expect(bytes.includes(Buffer.from(KEY))).toBe(false);
      }
      const counts: Record<string, number> = {};
      for (const table of STRIPE_TABLES) {
        const instance = await DuckDBInstance.create(":memory:");
        const connection = await instance.connect();
        await connection.run("SET TimeZone = 'UTC'");
        await loadStripe(connection, {
          ...options,
          source: { ...source, table },
          rows: false,
          statement: undefined,
        });
        counts[table] = Number(
          (await connection.runAndReadAll("SELECT count(*) FROM hm_stripe")).getRows()[0]?.[0],
        );
        connection.closeSync();
        instance.closeSync();
      }
      console.log(JSON.stringify({ first, second, counts }));
      expect(counts.customers).toBeGreaterThan(0);
    });
  },
);
