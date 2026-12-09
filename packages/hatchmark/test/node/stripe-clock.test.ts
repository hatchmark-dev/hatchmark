import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { expect, it } from "vitest";
import { loadStripe, mirrorFile, syncStripe } from "../../src/node/stripe.js";
import { type Account, serveAccount } from "./stripe-sim.js";

it("reconciles expired events even if the CLI clock was moved back after the last sync", async () => {
  const day = 86_400;
  const start = Date.UTC(2025, 1, 1) / 1000;
  const end = start + 32 * day;
  const deleted = start + day;
  const fixture = { id: "cus_gone", object: "customer", created: start };
  const account: Account = {
    versions: new Map([
      [
        "customer:cus_gone",
        {
          kind: "customer",
          id: fixture.id,
          versions: [
            { at: start, body: fixture },
            { at: deleted, body: null },
          ],
        },
      ],
    ]),
    events: [
      {
        id: "evt_gone",
        type: "customer.deleted",
        created: deleted,
        object: { ...fixture, deleted: true },
      },
    ],
    truth: [],
    ledger: [],
    start,
    end,
  };
  const state = await mkdtemp(join(tmpdir(), "hatchmark-stripe-clock-"));
  const fake = await serveAccount(account, start);
  let clientNow = start;
  const options = {
    name: "fixture",
    key: "rk_test_fixtureClock01",
    env: {},
    state,
    source: { type: "stripe" as const, env: "STRIPE_FIXTURE", host: fake.origin },
    rate: 10_000,
    now: () => clientNow,
    sleep: async () => {},
  };
  const db = await DuckDBInstance.create(":memory:");
  try {
    await syncStripe(options);
    fake.at = end;
    clientNow = end - 4 * day;
    fake.fault = ({ path }) => {
      if (path === "/v1/events" && fake.at - deleted > 30 * day) {
        return { status: 200, body: { data: [], has_more: false } };
      }
    };
    await syncStripe(options);
    const conn = await db.connect();
    try {
      await loadStripe(conn, { ...options, rows: false, statement: "SELECT id FROM customers" });
      expect((await conn.runAndReadAll("SELECT id FROM hm_stripe")).getRowObjectsJS()).toEqual([]);
    } finally {
      conn.closeSync();
    }
  } finally {
    db.closeSync();
    await fake.close();
    await rm(state, { recursive: true, force: true });
  }
});

it("prunes stale rows after interruption between the last backfill page and generation cleanup", async () => {
  const day = 86_400;
  const start = Date.UTC(2025, 1, 1) / 1000;
  const end = start + 32 * day;
  const deleted = start + day;
  const fixture = { id: "cus_gone", object: "customer", created: start };
  const account: Account = {
    versions: new Map([
      [
        "customer:cus_gone",
        {
          kind: "customer",
          id: fixture.id,
          versions: [
            { at: start, body: fixture },
            { at: deleted, body: null },
          ],
        },
      ],
    ]),
    events: [],
    truth: [],
    ledger: [],
    start,
    end,
  };
  const state = await mkdtemp(join(tmpdir(), "hatchmark-stripe-resume-"));
  const fake = await serveAccount(account, start);
  const options = {
    name: "fixture",
    key: "rk_test_fixtureClock01",
    env: {},
    state,
    source: { type: "stripe" as const, env: "STRIPE_FIXTURE", host: fake.origin },
    rate: 10_000,
    now: () => fake.at,
    sleep: async () => {},
  };
  const db = await DuckDBInstance.create(":memory:");
  try {
    await syncStripe(options);
    fake.at = end;
    const checkpoint = await DuckDBInstance.create(mirrorFile(state, options.source, options.key));
    const writer = await checkpoint.connect();
    try {
      await writer.run(`UPDATE hm_meta SET value = CASE
        WHEN key = 'generation' THEN '2'
        WHEN key IN ('events_from', 'balance_from') THEN '${end - 300}'
        ELSE value END`);
      expect(
        (
          await writer.runAndReadAll(
            "SELECT count(*)::INT AS pending FROM hm_progress WHERE NOT done",
          )
        ).getRowObjectsJS(),
      ).toEqual([{ pending: 0 }]);
      expect(
        (
          await writer.runAndReadAll("SELECT id, seen::INT AS generation FROM hm_objects")
        ).getRowObjectsJS(),
      ).toEqual([{ id: "cus_gone", generation: 1 }]);
    } finally {
      writer.closeSync();
      checkpoint.closeSync();
    }
    await syncStripe(options);
    const conn = await db.connect();
    try {
      await loadStripe(conn, { ...options, rows: false, statement: "SELECT id FROM customers" });
      expect((await conn.runAndReadAll("SELECT id FROM hm_stripe")).getRowObjectsJS()).toEqual([]);
    } finally {
      conn.closeSync();
    }
  } finally {
    db.closeSync();
    await fake.close();
    await rm(state, { recursive: true, force: true });
  }
});
