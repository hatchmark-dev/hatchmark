import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, expect, it } from "vitest";
import { loadStripe, syncStripe } from "../../src/node/stripe.js";
import { type Account, type Json, type Kind, objectsAt, serveAccount } from "./stripe-sim.js";

const DAY = 86400;
const start = Date.UTC(2025, 2, 1) / 1000;
const finish = start + 31 * DAY;
const cleanup: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const close of cleanup) await close();
});

function account(): Account {
  return { versions: new Map(), events: [], truth: [], ledger: [], start, end: finish };
}

function write(acct: Account, kind: Kind, id: string, body: Json | null, at = start) {
  const key = `${kind}:${id}`;
  const entry = acct.versions.get(key) ?? { kind, id, versions: [] };
  acct.versions.set(key, entry);
  entry.versions.push({ at, body: body === null ? null : { ...body, object: kind, id } });
}

function recurring(
  acct: Account,
  cfg: { status?: string; active?: boolean; cancelAt?: number; periodEnd?: number } = {},
) {
  const status = cfg.status ?? "active";
  const periodEnd = cfg.periodEnd ?? finish;
  const price = {
    created: start,
    active: cfg.active ?? true,
    product: "prod_fixture",
    unit_amount_decimal: "10000",
    currency: "usd",
    type: "recurring",
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
  };
  write(acct, "customer", "cus_fixture", { created: start });
  write(acct, "product", "prod_fixture", { created: start, name: "Fixture" });
  write(acct, "price", "price_fixture", price);
  write(acct, "subscription", "sub_fixture", {
    created: start,
    customer: "cus_fixture",
    currency: "usd",
    status,
    start_date: start,
    cancel_at: cfg.cancelAt ?? null,
    items: {
      has_more: false,
      data: [
        {
          id: "si_fixture",
          price: { id: "price_fixture", ...price },
          quantity: 1,
          current_period_start: start,
          current_period_end: Math.min(cfg.cancelAt ?? periodEnd, periodEnd),
        },
      ],
    },
  });
  write(acct, "invoice", "in_fixture", {
    created: start,
    customer: "cus_fixture",
    status: "open",
    currency: "usd",
    lines: {
      data: [
        {
          id: "il_fixture",
          currency: "usd",
          amount: 10000,
          quantity_decimal: "1",
          period: { start, end: periodEnd },
          pricing: { price_details: { price: "price_fixture", product: "prod_fixture" } },
          parent: {
            subscription_item_details: {
              subscription: "sub_fixture",
              subscription_item: "si_fixture",
              proration: false,
            },
          },
        },
      ],
      has_more: false,
    },
  });
}

function first(acct: Account, key: string): Json {
  const body = acct.versions.get(key)?.versions[0]?.body;
  if (body === undefined || body === null) throw new Error(`no ${key}`);
  return body;
}

async function setup(
  acct: Account,
  at: number,
  existing?: { state: string; fake: Awaited<ReturnType<typeof serveAccount>> },
  key = "rk_test_fixtureMain01",
) {
  const fake = existing?.fake ?? (await serveAccount(acct, at));
  const state = existing?.state ?? (await mkdtemp(join(tmpdir(), "hatchmark-stripe-fixture-")));
  if (existing === undefined)
    cleanup.push(fake.close, () => rm(state, { recursive: true, force: true }));
  const options = {
    name: "billing",
    key,
    env: {},
    state,
    rate: 100000,
    now: () => fake.at,
    source: { type: "stripe" as const, env: "STRIPE_KEY", host: fake.origin },
    sleep: async () => {},
  };
  const query = async (statement: string) => {
    const db = await DuckDBInstance.create(":memory:");
    const conn = await db.connect();
    try {
      await conn.run("SET TimeZone = 'UTC'");
      await loadStripe(conn, { ...options, rows: false, statement });
      const reader = await conn.runAndReadAll("SELECT * FROM hm_stripe");
      return reader.getRowObjectsJS();
    } finally {
      conn.closeSync();
      db.closeSync();
    }
  };
  const mrr = async (t: number) =>
    Number(
      (
        await query(
          `SELECT coalesce(sum(mrr),0) AS v FROM mrr_segments WHERE starts_at <= to_timestamp(${t}) AND (ends_at IS NULL OR ends_at > to_timestamp(${t}))`,
        )
      )[0]?.v,
    );
  return { fake, state, options, query, mrr, sync: () => syncStripe(options) };
}

it.each(["archived", "inline"])(
  "fresh sync: %s price stays in prices and its already-running plan stays in MRR",
  async (mode) => {
    const acct = account();
    recurring(acct, { active: false });
    const source = await setup(acct, start + 10 * DAY);
    source.fake.fault = ({ path, query }) => {
      if (path !== "/v1/prices") return;
      const active = query.get("active") !== "false";
      return {
        status: 200,
        body: {
          data:
            mode === "inline"
              ? []
              : objectsAt(acct, "price", source.fake.at).filter((p) => p.active === active),
          has_more: false,
        },
      };
    };
    await source.sync();
    const before = await source.query("SELECT id FROM prices");
    const mrr = await source.mrr(start + DAY);
    expect({ prices: before.map((r) => r.id), mrr }).toEqual({
      prices: ["price_fixture"],
      mrr: 100,
    });
  },
);

it("incremental sync: charge dispute.updated/created payload is a dispute, not a charge", async () => {
  const acct = account();
  const disputed = start + 5 * DAY;
  write(acct, "charge", "ch_fixture", { created: start, disputed: false, currency: "usd" });
  write(
    acct,
    "charge",
    "ch_fixture",
    { created: start, disputed: true, currency: "usd" },
    disputed,
  );
  acct.events.push({
    id: "evt_dispute",
    type: "charge.dispute.created",
    created: disputed,
    object: { object: "dispute", id: "dp_fixture", charge: "ch_fixture" },
  });
  const source = await setup(acct, start + 2 * DAY);
  await source.sync();
  source.fake.at = disputed + DAY;
  await source.sync();
  expect(await source.query("SELECT disputed FROM charges")).toEqual([{ disputed: true }]);
});

it("counts no MRR for the unpaid invoice of a subscription that turned unpaid", async () => {
  const acct = account();
  recurring(acct, { status: "unpaid" });
  const key = "subscription:sub_fixture";
  const object = { ...first(acct, key) };
  const unpaidAt = start + 10 * DAY;
  Object.assign(first(acct, key), { status: "past_due" });
  write(acct, "subscription", "sub_fixture", object, unpaidAt);
  acct.events.push({
    id: "evt_unpaid",
    type: "customer.subscription.updated",
    created: unpaidAt,
    object,
  });
  const source = await setup(acct, start + 12 * DAY);
  await source.sync();
  expect(await source.mrr(start + 11 * DAY)).toBe(0);
});

it("MRR ends at scheduled cancellation, not at the original unprorated invoice end", async () => {
  const acct = account();
  const cancelAt = finish - 7 * DAY;
  recurring(acct, { cancelAt });
  const source = await setup(acct, cancelAt - DAY);
  await source.sync();
  expect([await source.mrr(cancelAt - 1), await source.mrr(cancelAt)]).toEqual([100, 0]);
});

it("normalizes a monthly proration independently when annual and monthly items share an end date", async () => {
  const acct = account();
  recurring(acct);
  const yearStart = Date.UTC(2024, 3, 1) / 1000;
  const change = start + 10 * DAY;
  const inv = first(acct, "invoice:in_fixture");
  const sub = first(acct, "subscription:sub_fixture");
  const lines = (inv.lines as { data: Json[] }).data;
  const items = (sub.items as { data: Json[] }).data;
  for (const [id, interval, amount, lineStart, proration] of [
    ["yearly", "year", 120000, yearStart, false],
    ["addon", "month", Math.round((10000 * (finish - change)) / (finish - start)), change, true],
  ] as const) {
    const price = {
      type: "recurring",
      created: yearStart,
      active: true,
      unit_amount_decimal: interval === "year" ? "120000" : "10000",
      currency: "usd",
      recurring: { interval, interval_count: 1, usage_type: "licensed" },
      product: "prod_fixture",
    };
    write(acct, "price", `price_${id}`, price, yearStart);
    const line = {
      ...lines[0],
      id: `il_${id}`,
      amount,
      period: { start: lineStart, end: finish },
      pricing: { price_details: { price: `price_${id}`, product: "prod_fixture" } },
      parent: {
        subscription_item_details: {
          subscription: "sub_fixture",
          subscription_item: `si_${id}`,
          proration,
        },
      },
    };
    items.push({
      id: `si_${id}`,
      price: { id: `price_${id}`, ...price },
      current_period_start: interval === "year" ? yearStart : start,
      current_period_end: finish,
      quantity: 1,
    });
    write(
      acct,
      "invoice",
      `in_${id}`,
      { ...inv, created: lineStart, lines: { data: [line], has_more: false } },
      lineStart,
    );
  }
  sub.billing_mode = { type: "flexible" };
  const source = await setup(acct, change + DAY);
  await source.sync();
  expect([await source.mrr(change - 1), await source.mrr(change)]).toEqual([200, 300]);
});

it("isolates two keys on the same origin and the same state, without a lookup during check", async () => {
  const acct = account();
  const a = await setup(acct, start);
  const keyB = "rk_test_fixtureOther01";
  const b = await setup(acct, start, a, keyB);
  a.fake.fault = ({ path, headers }) => {
    if (path !== "/v1/customers") return;
    const id = headers.authorization === `Bearer ${keyB}` ? "cus_b" : "cus_a";
    return {
      status: 200,
      body: { data: [{ id, object: "customer", created: start }], has_more: false },
    };
  };
  await a.sync();
  expect(await b.query("SELECT id FROM customers")).toEqual([]);
  await b.sync();
  expect(await a.query("SELECT id FROM customers")).toEqual([{ id: "cus_a" }]);
  expect(await b.query("SELECT id FROM customers")).toEqual([{ id: "cus_b" }]);
});

it("waits for the full Retry-After Stripe asks for", async () => {
  const source = await setup(account(), start);
  const waits: number[] = [];
  let first = true;
  source.fake.fault = ({ path }) => {
    if (path !== "/v1/customers" || !first) return;
    first = false;
    return { status: 429, headers: { "retry-after": "120" } };
  };
  await syncStripe({
    ...source.options,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  expect(Math.max(...waits)).toBeGreaterThanOrEqual(120000);
});

it("uses the pre-midnight FX rate in the preceding UTC day's snapshot", async () => {
  const acct = account();
  recurring(acct);
  const inv = first(acct, "invoice:in_fixture");
  inv.currency = "eur";
  for (const line of (inv.lines as { data: Json[] }).data) line.currency = "eur";
  for (const [i, rate, at] of [
    [1, 1.1, start + 60],
    [2, 1.2, start + DAY],
  ]) {
    write(acct, "charge", `ch_${i}`, { created: at, currency: "eur" }, at);
    write(
      acct,
      "balance_transaction",
      `txn_${i}`,
      { created: at, currency: "usd", exchange_rate: rate, source: `ch_${i}` },
      at,
    );
  }
  const source = await setup(acct, start + 2 * DAY);
  await source.sync();
  const rows = await source.query(
    "SELECT mrr_converted FROM mrr_daily WHERE day = DATE '2025-03-01'",
  );
  expect(rows.map((row) => Number(row.mrr_converted))).toEqual([110]);
});
