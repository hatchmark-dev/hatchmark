import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { expect, it } from "vitest";
import { loadStripe, syncStripe } from "../../src/node/stripe.js";
import { serveAccount, simulate } from "./stripe-sim.js";

it("includes the completed sync's UTC day when the host clock is behind Stripe across midnight", async () => {
  const account = simulate({ customers: 60, seed: 11 });
  const stripeMidnight = Math.floor(account.end / 86_400) * 86_400;
  const fake = await serveAccount(account, stripeMidnight + 15 * 60);
  const state = await mkdtemp(join(tmpdir(), "hatchmark-stripe-asof-"));
  const options = {
    name: "fixture",
    key: "rk_test_fixtureAsof01",
    env: {},
    state,
    source: { type: "stripe" as const, env: "STRIPE_FIXTURE", host: fake.origin },
    rate: 10_000,
    now: () => fake.at - 30 * 60,
    sleep: async () => {},
  };
  const db = await DuckDBInstance.create(":memory:");
  try {
    await syncStripe(options);
    const connection = await db.connect();
    try {
      await connection.run("SET TimeZone = 'UTC'");
      await loadStripe(connection, {
        ...options,
        rows: false,
        statement: "SELECT cast(max(day) AS VARCHAR) AS day FROM mrr_daily",
      });
      const result = await connection.runAndReadAll("SELECT day FROM hm_stripe");
      expect(result.getRowObjectsJS()).toEqual([
        { day: new Date(stripeMidnight * 1000).toISOString().slice(0, 10) },
      ]);
    } finally {
      connection.closeSync();
    }
  } finally {
    db.closeSync();
    await fake.close();
    await rm(state, { recursive: true, force: true });
  }
});
