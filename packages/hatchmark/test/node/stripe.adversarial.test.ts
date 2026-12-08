import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadStripe, syncStripe } from "../../src/node/stripe.js";
import { serveAccount, simulate, truthAt } from "./stripe-sim.js";

vi.setConfig({ testTimeout: 600_000 });

const FULL = process.env.HM_SWEEP === "full";
const DAY = 86_400;
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("stripe MRR across simulated accounts", () => {
  const seeds = FULL ? Array.from({ length: 30 }, (_, i) => 100 + i) : [101, 102, 103];
  it.each(seeds)(
    "seed %i: MRR at random instants, day ends and change instants matches the plan state",
    async (seed) => {
      const rnd = random(seed);
      const acct = simulate({
        seed,
        customers: 40 + Math.floor(rnd() * 80),
        cancel: rnd() * 0.12,
        change: rnd() * 0.3,
        growing: rnd() < 0.5,
      });
      const fake = await serveAccount(acct, acct.end, 1 + Math.floor(rnd() * 10));
      const state = await mkdtemp(path.join(tmpdir(), "hatchmark-stripe-sweep-"));
      roots.push(state);
      const options = {
        name: "billing",
        source: { type: "stripe" as const, env: "STRIPE_KEY", host: fake.origin },
        key: "rk_test_sweepKey0123456789",
        env: {},
        state,
        rate: 10_000,
        now: () => fake.at,
        sleep: async () => {},
      };
      try {
        await syncStripe(options);
        const instants = new Set<number>();
        for (let i = 0; i < 40; i++)
          instants.add(acct.start + Math.floor(rnd() * (acct.end - acct.start)));
        for (const span of acct.truth.filter(() => rnd() < 0.05)) {
          for (const t of [span.from, span.from - 1, span.to - 1])
            if (t > acct.start && t < acct.end) instants.add(t);
        }
        for (let d = Math.ceil(acct.start / DAY) * DAY; d < acct.end; d += 37 * DAY)
          instants.add(d);
        const instance = await DuckDBInstance.create(":memory:");
        const connection = await instance.connect();
        try {
          await connection.run("SET TimeZone = 'UTC'");
          await loadStripe(connection, {
            ...options,
            rows: false,
            statement:
              "SELECT customer, currency, epoch(starts_at) AS s, epoch(ends_at) AS e, mrr FROM mrr_segments",
          });
          const segments = (await connection.runAndReadAll("SELECT * FROM hm_stripe")).getRowsJS();
          for (const t of instants) {
            const model = new Map<string, number>();
            for (const [customer, currency, s, e, mrr] of segments) {
              if (Number(s) <= t && (e === null || t < Number(e))) {
                const key = `${customer}|${currency}`;
                model.set(key, (model.get(key) ?? 0) + Number(mrr));
              }
            }
            const truth = truthAt(acct, t);
            for (const key of new Set([...truth.keys(), ...model.keys()])) {
              const gap = Math.abs((truth.get(key) ?? 0) - (model.get(key) ?? 0));
              expect(gap, `seed ${seed} ${key} at ${t}`).toBeLessThanOrEqual(
                key.endsWith("|jpy") ? 1 : 0.1,
              );
            }
          }
        } finally {
          connection.closeSync();
          instance.closeSync();
        }
      } finally {
        await fake.close();
      }
    },
  );
});
