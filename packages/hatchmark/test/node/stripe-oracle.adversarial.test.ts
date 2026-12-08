import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { stripeViews } from "../../src/node/stripe-model.js";

type Json = Record<string, unknown>;
const T = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 1000;
const DAY = 86_400;

interface Obj {
  kind: string;
  id: string;
  created: number;
  body: Json;
}

class Acct {
  objs: Obj[] = [];
  n = 0;
  add(kind: string, body: Json) {
    const created = (body.created ?? body.date ?? 0) as number;
    this.objs.push({ kind, id: String(body.id), created, body: { object: kind, ...body } });
  }
  product(id: string) {
    this.add("product", { id, name: id, active: true, created: T(2025, 1, 1) });
  }
  price(id: string, unit: number, interval: string, opts: Json = {}) {
    const currency = (opts.currency as string) ?? "usd";
    const body = {
      id,
      product: `prod_${id}`,
      type: "recurring",
      currency,
      unit_amount: unit,
      unit_amount_decimal: String(unit),
      billing_scheme: "per_unit",
      recurring: {
        interval,
        interval_count: (opts.count as number) ?? 1,
        usage_type: (opts.usage as string) ?? "licensed",
      },
      tax_behavior: "exclusive",
      created: T(2025, 1, 1),
      active: true,
    };
    this.product(`prod_${id}`);
    this.add("price", body);
    return body;
  }
  customer(id: string, currency = "usd") {
    this.add("customer", { id, email: `${id}@example.com`, currency, created: T(2025, 12, 1) });
  }
  sub(
    id: string,
    customer: string,
    items: { id: string; price: Json; quantity: number }[],
    o: Json = {},
  ) {
    this.add("subscription", {
      id,
      customer,
      status: o.status ?? "active",
      currency: (items[0]?.price.currency as string) ?? "usd",
      created: o.created ?? T(2026, 1, 1),
      start_date: o.created ?? T(2026, 1, 1),
      cancel_at: o.cancel_at ?? null,
      cancel_at_period_end: o.cancel_at_period_end ?? false,
      canceled_at: o.canceled_at ?? null,
      ended_at: o.ended_at ?? null,
      trial_start: o.trial_start ?? null,
      trial_end: o.trial_end ?? null,
      items: {
        object: "list",
        has_more: false,
        data: items.map((it) => ({
          id: it.id,
          object: "subscription_item",
          price: it.price,
          quantity: it.quantity,
          created: T(2026, 1, 1),
        })),
      },
    });
  }
  line(l: {
    sub: string;
    item: string | null;
    price: Json;
    amount: number;
    start: number;
    end: number;
    qty?: number;
    proration?: boolean;
    credited?: string[];
    discount?: number | undefined;
    inclusiveTax?: number;
    id?: string;
  }): Json {
    return {
      id: l.id ?? `il_${++this.n}`,
      object: "line_item",
      amount: l.amount,
      currency: l.price.currency,
      discount_amounts: l.discount ? [{ amount: l.discount, discount: "di_x" }] : [],
      parent: {
        type: "subscription_item_details",
        subscription_item_details: {
          subscription: l.sub,
          subscription_item: l.item,
          proration: l.proration ?? false,
          proration_details: {
            credited_items: l.credited ? { invoice: "in_x", invoice_line_items: l.credited } : null,
          },
          invoice_item: null,
        },
      },
      period: { start: l.start, end: l.end },
      pricing: {
        type: "price_details",
        price_details: { price: l.price.id, product: l.price.product },
      },
      quantity: l.qty ?? 1,
      taxes: l.inclusiveTax
        ? [{ amount: l.inclusiveTax, tax_behavior: "inclusive", type: "tax_rate_details" }]
        : [],
    };
  }
  invoice(
    id: string,
    customer: string,
    sub: string,
    status: string,
    created: number,
    lines: Json[],
  ) {
    this.add("invoice", {
      id,
      customer,
      status,
      currency: lines[0]?.currency ?? "usd",
      created,
      parent: { type: "subscription_details", subscription_details: { subscription: sub } },
      lines: { object: "list", has_more: false, data: lines },
    });
  }
  fx(currency: string, at: number, rate: number, settle = "usd") {
    const ch = `ch_${++this.n}`;
    this.add("charge", { id: ch, currency, amount: 1000, created: at, status: "succeeded" });
    this.add("balance_transaction", {
      id: `txn_${this.n}`,
      type: "charge",
      reporting_category: "charge",
      source: ch,
      currency: settle,
      amount: Math.round(1000 * rate),
      fee: 0,
      net: Math.round(1000 * rate),
      exchange_rate: rate,
      created: at,
    });
  }
}

async function open(acct: Acct, syncedAt: number, threads?: number) {
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  await c.run("SET TimeZone = 'UTC'");
  if (threads !== undefined) await c.run(`SET threads = ${threads}`);
  await c.run(
    "CREATE TABLE objs (kind VARCHAR, id VARCHAR, created BIGINT, body VARCHAR, seen BIGINT)",
  );
  for (const o of acct.objs) {
    const q = (s: string) => `'${s.replaceAll("'", "''")}'`;
    await c.run(
      `INSERT INTO objs VALUES (${q(o.kind)}, ${q(o.id)}, ${o.created}, ${q(JSON.stringify(o.body))}, 1)`,
    );
  }
  for (const s of stripeViews("objs", `to_timestamp(${syncedAt})`)) await c.run(s);
  const rows = async (sql: string) =>
    (await c.runAndReadAll(sql)).getRowObjectsJS() as Record<string, unknown>[];
  return {
    rows,
    async mrr(customer: string, t: number) {
      const r = await rows(
        `SELECT coalesce(sum(mrr), 0) AS mrr FROM mrr_segments WHERE customer = '${customer}'
         AND starts_at <= to_timestamp(${t}) AND (ends_at IS NULL OR to_timestamp(${t}) < ends_at)`,
      );
      return Number(r[0]?.mrr);
    },
    async movements(customer: string) {
      return (
        await rows(
          `SELECT epoch(moved_at)::BIGINT AS at, kind, amount::DOUBLE AS amount FROM mrr_movements WHERE customer = '${customer}' ORDER BY moved_at`,
        )
      ).map((r) => ({ at: Number(r.at), kind: String(r.kind), amount: Number(r.amount) }));
    },
    close() {
      c.closeSync();
      db.closeSync();
    },
  };
}

const prorate = (minor: number, from: number, start: number, end: number) =>
  Math.round((minor * (end - from)) / (end - start));

const J1 = T(2026, 1, 1);
const J16 = T(2026, 1, 16);
const F1 = T(2026, 2, 1);
const M1 = T(2026, 3, 1);
const at = (y: number, m: number, d: number) => T(y, m, d) + 12 * 3600;

function changeAccount(opts: { firstStatus: string; from: number; to: number; discount?: number }) {
  const a = new Acct();
  a.customer("cus_1");
  const A = a.price("price_a", opts.from, "month");
  const B = a.price("price_b", opts.to, "month");
  a.sub("sub_1", "cus_1", [{ id: "si_1", price: B, quantity: 1 }]);
  const l1 = a.line({
    sub: "sub_1",
    item: "si_1",
    price: A,
    amount: opts.from,
    start: J1,
    end: F1,
    discount: opts.discount,
  });
  a.invoice("in_1", "cus_1", "sub_1", opts.firstStatus, J1, [l1]);
  a.invoice("in_2", "cus_1", "sub_1", "paid", J16, [
    a.line({
      sub: "sub_1",
      item: "si_1",
      price: A,
      amount: -prorate(opts.from, J16, J1, F1),
      start: J16,
      end: F1,
      proration: true,
      credited: [String(l1.id)],
    }),
    a.line({
      sub: "sub_1",
      item: "si_1",
      price: B,
      amount: prorate(opts.to, J16, J1, F1),
      start: J16,
      end: F1,
      proration: true,
    }),
  ]);
  a.invoice("in_3", "cus_1", "sub_1", "paid", F1, [
    a.line({ sub: "sub_1", item: "si_1", price: B, amount: opts.to, start: F1, end: M1 }),
  ]);
  return a;
}

const SYNC = T(2026, 2, 20);
const near = (got: number, want: number, tol = 0.1) =>
  expect(Math.abs(got - want), `got ${got}, want ${want}`).toBeLessThanOrEqual(tol);

describe("MRR oracle: proration", () => {
  it("upgrade with a credit naming a paid line moves to the new rate", async () => {
    const db = await open(changeAccount({ firstStatus: "paid", from: 10000, to: 20000 }), SYNC);
    near(await db.mrr("cus_1", at(2026, 1, 10)), 100);
    near(await db.mrr("cus_1", at(2026, 1, 20)), 200);
    near(await db.mrr("cus_1", at(2026, 2, 10)), 200);
    db.close();
  });

  for (const status of ["void", "uncollectible"]) {
    it(`upgrade after a ${status} invoice: the credit takes off what that line counted (0)`, async () => {
      const db = await open(changeAccount({ firstStatus: status, from: 10000, to: 20000 }), SYNC);
      near(await db.mrr("cus_1", at(2026, 1, 10)), 0);
      near(await db.mrr("cus_1", at(2026, 1, 20)), 200);
      db.close();
    });
    it(`downgrade after a ${status} invoice never makes MRR negative`, async () => {
      const db = await open(changeAccount({ firstStatus: status, from: 20000, to: 10000 }), SYNC);
      const mid = await db.mrr("cus_1", at(2026, 1, 20));
      const moves = await db.movements("cus_1");
      expect(
        mid,
        `MRR on Jan 20 is ${mid}; movements ${JSON.stringify(moves)}`,
      ).toBeGreaterThanOrEqual(0);
      near(mid, 100);
      db.close();
    });
  }

  it("once coupon on the first period, then an upgrade", async () => {
    const db = await open(
      changeAccount({ firstStatus: "paid", from: 10000, to: 20000, discount: 5000 }),
      SYNC,
    );
    near(await db.mrr("cus_1", at(2026, 1, 10)), 50);
    near(await db.mrr("cus_1", at(2026, 1, 20)), 200);
    near(await db.mrr("cus_1", at(2026, 2, 10)), 200);
    db.close();
  });

  it("forever 20% coupon through an upgrade", async () => {
    const a = new Acct();
    a.customer("cus_1");
    const A = a.price("price_a", 10000, "month");
    const B = a.price("price_b", 20000, "month");
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: B, quantity: 1 }]);
    const l1 = a.line({
      sub: "sub_1",
      item: "si_1",
      price: A,
      amount: 10000,
      discount: 2000,
      start: J1,
      end: F1,
    });
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [l1]);
    const ch = prorate(20000, J16, J1, F1);
    a.invoice("in_2", "cus_1", "sub_1", "paid", J16, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: -prorate(10000, J16, J1, F1),
        start: J16,
        end: F1,
        proration: true,
        credited: [String(l1.id)],
      }),
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: B,
        amount: ch,
        discount: Math.round(ch * 0.2),
        start: J16,
        end: F1,
        proration: true,
      }),
    ]);
    a.invoice("in_3", "cus_1", "sub_1", "paid", F1, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: B,
        amount: 20000,
        discount: 4000,
        start: F1,
        end: M1,
      }),
    ]);
    const db = await open(a, SYNC);
    near(await db.mrr("cus_1", at(2026, 1, 10)), 80);
    near(await db.mrr("cus_1", at(2026, 1, 20)), 160);
    near(await db.mrr("cus_1", at(2026, 2, 10)), 160);
    db.close();
  });

  it("two changes in one period, the second credit naming the first charge", async () => {
    const a = new Acct();
    a.customer("cus_1");
    const A = a.price("price_a", 10000, "month");
    const B = a.price("price_b", 20000, "month");
    const C = a.price("price_c", 30000, "month");
    const J10 = T(2026, 1, 10);
    const J20 = T(2026, 1, 20);
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: C, quantity: 1 }]);
    const l1 = a.line({ sub: "sub_1", item: "si_1", price: A, amount: 10000, start: J1, end: F1 });
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [l1]);
    const chB = a.line({
      sub: "sub_1",
      item: "si_1",
      price: B,
      amount: prorate(20000, J10, J1, F1),
      start: J10,
      end: F1,
      proration: true,
    });
    a.invoice("in_2", "cus_1", "sub_1", "paid", J10, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: -prorate(10000, J10, J1, F1),
        start: J10,
        end: F1,
        proration: true,
        credited: [String(l1.id)],
      }),
      chB,
    ]);
    a.invoice("in_3", "cus_1", "sub_1", "paid", J20, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: B,
        amount: -prorate(20000, J20, J1, F1),
        start: J20,
        end: F1,
        proration: true,
        credited: [String(chB.id)],
      }),
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: C,
        amount: prorate(30000, J20, J1, F1),
        start: J20,
        end: F1,
        proration: true,
      }),
    ]);
    const db = await open(a, T(2026, 1, 25));
    near(await db.mrr("cus_1", at(2026, 1, 5)), 100);
    near(await db.mrr("cus_1", at(2026, 1, 15)), 200);
    near(await db.mrr("cus_1", at(2026, 1, 24)), 300);
    db.close();
  });

  it("seat increase 1 -> 3 with a repeating 50% coupon still running", async () => {
    const a = new Acct();
    a.customer("cus_1");
    const A = a.price("price_a", 10000, "month");
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: A, quantity: 3 }]);
    const l1 = a.line({
      sub: "sub_1",
      item: "si_1",
      price: A,
      amount: 10000,
      discount: 5000,
      start: J1,
      end: F1,
    });
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [l1]);
    const ch = prorate(30000, J16, J1, F1);
    a.invoice("in_2", "cus_1", "sub_1", "paid", J16, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: -prorate(10000, J16, J1, F1),
        start: J16,
        end: F1,
        proration: true,
        credited: [String(l1.id)],
      }),
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: ch,
        qty: 3,
        discount: Math.round(ch / 2),
        start: J16,
        end: F1,
        proration: true,
      }),
    ]);
    a.invoice("in_3", "cus_1", "sub_1", "paid", F1, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: 30000,
        qty: 3,
        discount: 15000,
        start: F1,
        end: M1,
      }),
    ]);
    a.invoice("in_4", "cus_1", "sub_1", "paid", M1, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: 30000,
        qty: 3,
        start: M1,
        end: T(2026, 4, 1),
      }),
    ]);
    const db = await open(a, T(2026, 3, 20));
    near(await db.mrr("cus_1", at(2026, 1, 10)), 50);
    near(await db.mrr("cus_1", at(2026, 1, 20)), 150);
    near(await db.mrr("cus_1", at(2026, 2, 10)), 150);
    near(await db.mrr("cus_1", at(2026, 3, 10)), 300);
    db.close();
  });

  it("annual plan upgraded mid-year", async () => {
    const a = new Acct();
    a.customer("cus_1");
    const A = a.price("price_a", 120000, "year");
    const B = a.price("price_b", 240000, "year");
    const Y1 = T(2027, 1, 1);
    const JUL = T(2026, 7, 1);
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: B, quantity: 1 }]);
    const l1 = a.line({ sub: "sub_1", item: "si_1", price: A, amount: 120000, start: J1, end: Y1 });
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [l1]);
    a.invoice("in_2", "cus_1", "sub_1", "paid", JUL, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: -prorate(120000, JUL, J1, Y1),
        start: JUL,
        end: Y1,
        proration: true,
        credited: [String(l1.id)],
      }),
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: B,
        amount: prorate(240000, JUL, J1, Y1),
        start: JUL,
        end: Y1,
        proration: true,
      }),
    ]);
    const db = await open(a, T(2026, 8, 1));
    near(await db.mrr("cus_1", at(2026, 3, 1)), 100);
    near(await db.mrr("cus_1", at(2026, 7, 20)), 200);
    db.close();
  });

  it("JPY upgrade, zero-decimal", async () => {
    const a = new Acct();
    a.customer("cus_1", "jpy");
    const A = a.price("price_a", 10000, "month", { currency: "jpy" });
    const B = a.price("price_b", 15000, "month", { currency: "jpy" });
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: B, quantity: 1 }]);
    const l1 = a.line({ sub: "sub_1", item: "si_1", price: A, amount: 10000, start: J1, end: F1 });
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [l1]);
    a.invoice("in_2", "cus_1", "sub_1", "paid", J16, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: -prorate(10000, J16, J1, F1),
        start: J16,
        end: F1,
        proration: true,
        credited: [String(l1.id)],
      }),
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: B,
        amount: prorate(15000, J16, J1, F1),
        start: J16,
        end: F1,
        proration: true,
      }),
    ]);
    const db = await open(a, T(2026, 1, 25));
    near(await db.mrr("cus_1", at(2026, 1, 10)), 10000, 1);
    near(await db.mrr("cus_1", at(2026, 1, 20)), 15000, 1);
    db.close();
  });
});

describe("MRR oracle: states", () => {
  it("multi-item with a metered item, inclusive tax and a weekly price", async () => {
    const a = new Acct();
    a.customer("cus_1");
    const L = a.price("price_l", 6000, "month");
    const M = a.price("price_m", 0, "month", { usage: "metered" });
    const W = a.price("price_w", 1000, "week");
    a.sub("sub_1", "cus_1", [
      { id: "si_l", price: L, quantity: 2 },
      { id: "si_m", price: M, quantity: 1 },
    ]);
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [
      a.line({
        sub: "sub_1",
        item: "si_l",
        price: L,
        amount: 12000,
        qty: 2,
        inclusiveTax: 2000,
        start: J1,
        end: F1,
      }),
      a.line({
        sub: "sub_1",
        item: "si_m",
        price: M,
        amount: 3712,
        start: T(2025, 12, 1),
        end: J1,
      }),
    ]);
    a.sub("sub_2", "cus_1", [{ id: "si_w", price: W, quantity: 1 }]);
    a.invoice("in_w", "cus_1", "sub_2", "paid", J1, [
      a.line({ sub: "sub_2", item: "si_w", price: W, amount: 1000, start: J1, end: J1 + 7 * DAY }),
    ]);
    const db = await open(a, T(2026, 1, 5));
    near(await db.mrr("cus_1", at(2026, 1, 3)), 100 + 43.333);
    db.close();
  });

  it("cancel_at_period_end stops at the period end, a canceled sub stays 0, past_due counts", async () => {
    const a = new Acct();
    a.customer("cus_1");
    a.customer("cus_2");
    const A = a.price("price_a", 10000, "month");
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: A, quantity: 1 }], {
      cancel_at: F1,
      cancel_at_period_end: true,
    });
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [
      a.line({ sub: "sub_1", item: "si_1", price: A, amount: 10000, start: J1, end: F1 }),
    ]);
    a.sub("sub_2", "cus_2", [{ id: "si_2", price: A, quantity: 1 }], { status: "past_due" });
    a.invoice("in_2", "cus_2", "sub_2", "paid", J1, [
      a.line({ sub: "sub_2", item: "si_2", price: A, amount: 10000, start: J1, end: F1 }),
    ]);
    a.invoice("in_3", "cus_2", "sub_2", "open", F1, [
      a.line({ sub: "sub_2", item: "si_2", price: A, amount: 10000, start: F1, end: M1 }),
    ]);
    const db = await open(a, T(2026, 2, 10));
    near(await db.mrr("cus_1", at(2026, 1, 20)), 100);
    near(await db.mrr("cus_1", at(2026, 2, 5)), 0);
    near(await db.mrr("cus_2", at(2026, 2, 5)), 100);
    near(await db.mrr("cus_2", at(2026, 3, 5)), 100);
    db.close();
  });

  it("trial converting is new at conversion; trial lapsing never has MRR", async () => {
    const a = new Acct();
    a.customer("cus_1");
    a.customer("cus_2");
    const A = a.price("price_a", 10000, "month");
    const J15 = T(2026, 1, 15);
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: A, quantity: 1 }], {
      trial_start: J1,
      trial_end: J15,
    });
    a.invoice("in_t", "cus_1", "sub_1", "paid", J1, [
      a.line({ sub: "sub_1", item: "si_1", price: A, amount: 0, start: J1, end: J15 }),
    ]);
    a.invoice("in_1", "cus_1", "sub_1", "paid", J15, [
      a.line({
        sub: "sub_1",
        item: "si_1",
        price: A,
        amount: 10000,
        start: J15,
        end: T(2026, 2, 15),
      }),
    ]);
    a.sub("sub_2", "cus_2", [{ id: "si_2", price: A, quantity: 1 }], {
      status: "canceled",
      trial_start: J1,
      trial_end: J15,
      ended_at: J15,
      canceled_at: J15,
    });
    a.invoice("in_t2", "cus_2", "sub_2", "paid", J1, [
      a.line({ sub: "sub_2", item: "si_2", price: A, amount: 0, start: J1, end: J15 }),
    ]);
    const db = await open(a, T(2026, 1, 25));
    near(await db.mrr("cus_1", at(2026, 1, 10)), 0);
    near(await db.mrr("cus_1", at(2026, 1, 20)), 100);
    expect(await db.movements("cus_1")).toEqual([{ at: J15, kind: "new", amount: 100 }]);
    expect(await db.movements("cus_2")).toEqual([]);
    db.close();
  });

  it("deleted customer after churn keeps its history; movements add up", async () => {
    const a = new Acct();
    const A = a.price("price_a", 10000, "month");
    a.sub("sub_1", "cus_gone", [{ id: "si_1", price: A, quantity: 1 }], {
      status: "canceled",
      ended_at: F1,
      canceled_at: J16,
    });
    a.invoice("in_1", "cus_gone", "sub_1", "paid", J1, [
      a.line({ sub: "sub_1", item: "si_1", price: A, amount: 10000, start: J1, end: F1 }),
    ]);
    const db = await open(a, T(2026, 2, 10));
    near(await db.mrr("cus_gone", at(2026, 1, 20)), 100);
    expect(await db.movements("cus_gone")).toEqual([
      { at: J1, kind: "new", amount: 100 },
      { at: F1, kind: "churn", amount: -100 },
    ]);
    db.close();
  });

  it("EUR converted at the latest payment's rate up to that day", async () => {
    const a = new Acct();
    a.customer("cus_1", "eur");
    a.customer("cus_us");
    const E = a.price("price_e", 10000, "month", { currency: "eur" });
    const U = a.price("price_u", 10000, "month");
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: E, quantity: 1 }]);
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [
      a.line({ sub: "sub_1", item: "si_1", price: E, amount: 10000, start: J1, end: F1 }),
    ]);
    a.invoice("in_2", "cus_1", "sub_1", "paid", F1, [
      a.line({ sub: "sub_1", item: "si_1", price: E, amount: 10000, start: F1, end: M1 }),
    ]);
    a.sub("sub_u", "cus_us", [{ id: "si_u", price: U, quantity: 1 }]);
    a.invoice("in_u", "cus_us", "sub_u", "paid", J1, [
      a.line({ sub: "sub_u", item: "si_u", price: U, amount: 10000, start: J1, end: F1 }),
    ]);
    a.fx("eur", J1 + 3600, 1.1);
    a.fx("eur", F1 + 3600, 1.2);
    for (let i = 0; i < 5; i++) a.fx("usd", J1 + i, 1, "usd");
    const db = await open(a, T(2026, 2, 10));
    const r = await db.rows(
      "SELECT day::VARCHAR AS day, mrr_converted::DOUBLE AS c FROM mrr_daily WHERE customer = 'cus_1' AND day IN ('2025-12-31', '2026-01-01', '2026-01-10', '2026-02-05') ORDER BY day",
    );
    expect(r).toEqual([
      { day: "2026-01-01", c: 110 },
      { day: "2026-01-10", c: 110 },
      { day: "2026-02-05", c: 120 },
    ]);
    db.close();
  });
});
