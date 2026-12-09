import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { stripeViews } from "../../src/node/stripe-model.js";

type Json = Record<string, unknown>;
const T = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 1000;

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
    discount?: number;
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

async function open(acct: Acct, syncedAt: number, threads?: number, reverse = false) {
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  await c.run("SET TimeZone = 'UTC'");
  if (threads !== undefined) await c.run(`SET threads = ${threads}`);
  await c.run(
    "CREATE TABLE objs (kind VARCHAR, id VARCHAR, created BIGINT, body VARCHAR, seen BIGINT)",
  );
  for (const o of reverse ? [...acct.objs].reverse() : acct.objs) {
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
const F1 = T(2026, 2, 1);
const M1 = T(2026, 3, 1);
const at = (y: number, m: number, d: number) => T(y, m, d) + 12 * 3600;

const near = (got: number, want: number, tol = 0.1) =>
  expect(Math.abs(got - want), `got ${got}, want ${want}`).toBeLessThanOrEqual(tol);

function pending(
  a: Acct,
  id: string,
  sub: string,
  item: string,
  price: Json,
  amount: number,
  start: number,
  end: number,
) {
  a.add("invoiceitem", {
    id,
    customer: "cus_1",
    invoice: null,
    amount,
    currency: price.currency,
    date: start,
    proration: true,
    period: { start, end },
    parent: {
      type: "subscription_details",
      subscription_details: { subscription: sub, subscription_item: item },
    },
    pricing: { type: "price_details", price_details: { price: price.id, product: price.product } },
    quantity: 1,
  });
}

function fromItem(l: Json, ii: string): Json {
  (
    l.parent as { subscription_item_details: { invoice_item: string | null } }
  ).subscription_item_details.invoice_item = ii;
  return l;
}

describe("stripe MRR regressions", () => {
  it("two pending-item changes in one period, invoiced later, mirror keeps the items' invoice null (no invoiceitem.updated event)", async () => {
    const a = new Acct();
    a.customer("cus_1");
    const A = a.price("price_a", 10000, "month");
    const B = a.price("price_b", 20000, "month");
    const C = a.price("price_c", 30000, "month");
    const J10 = T(2026, 1, 10);
    const J20 = T(2026, 1, 20);
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: C, quantity: 1 }]);
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [
      a.line({ sub: "sub_1", item: "si_1", price: A, amount: 10000, start: J1, end: F1 }),
    ]);
    const c1 = -prorate(10000, J10, J1, F1);
    const d1 = prorate(20000, J10, J1, F1);
    const c2 = -prorate(20000, J20, J1, F1);
    const d2 = prorate(30000, J20, J1, F1);
    pending(a, "ii_c1", "sub_1", "si_1", A, c1, J10, F1);
    pending(a, "ii_d1", "sub_1", "si_1", B, d1, J10, F1);
    pending(a, "ii_c2", "sub_1", "si_1", B, c2, J20, F1);
    pending(a, "ii_d2", "sub_1", "si_1", C, d2, J20, F1);
    a.invoice("in_2", "cus_1", "sub_1", "paid", F1, [
      fromItem(
        a.line({
          sub: "sub_1",
          item: "si_1",
          price: A,
          amount: c1,
          start: J10,
          end: F1,
          proration: true,
        }),
        "ii_c1",
      ),
      fromItem(
        a.line({
          sub: "sub_1",
          item: "si_1",
          price: B,
          amount: d1,
          start: J10,
          end: F1,
          proration: true,
        }),
        "ii_d1",
      ),
      fromItem(
        a.line({
          sub: "sub_1",
          item: "si_1",
          price: B,
          amount: c2,
          start: J20,
          end: F1,
          proration: true,
        }),
        "ii_c2",
      ),
      fromItem(
        a.line({
          sub: "sub_1",
          item: "si_1",
          price: C,
          amount: d2,
          start: J20,
          end: F1,
          proration: true,
        }),
        "ii_d2",
      ),
      a.line({ sub: "sub_1", item: "si_1", price: C, amount: 30000, start: F1, end: M1 }),
    ]);
    const got: string[] = [];
    for (const reverse of [false, true]) {
      for (const threads of [1, 8]) {
        const db = await open(a, T(2026, 2, 10), threads, reverse);
        got.push(
          `reverse=${reverse} threads=${threads}: Jan15=${await db.mrr("cus_1", at(2026, 1, 15))} Jan25=${await db.mrr("cus_1", at(2026, 1, 25))} Feb5=${await db.mrr("cus_1", at(2026, 2, 5))}`,
        );
        db.close();
      }
    }
    expect(got).toEqual(
      got.map((g) =>
        g.replace(/Jan15=[-\d.]+ Jan25=[-\d.]+ Feb5=[-\d.]+/, "Jan15=200 Jan25=300 Feb5=300"),
      ),
    );
  });

  it("cancel_at two periods out: MRR runs until cancel_at, churn dated cancel_at", async () => {
    const a = new Acct();
    a.customer("cus_1");
    const A = a.price("price_a", 10000, "month");
    const A15 = T(2026, 4, 15);
    a.sub("sub_1", "cus_1", [{ id: "si_1", price: A, quantity: 1 }], { cancel_at: A15 });
    a.invoice("in_1", "cus_1", "sub_1", "paid", J1, [
      a.line({ sub: "sub_1", item: "si_1", price: A, amount: 10000, start: J1, end: F1 }),
    ]);
    const db = await open(a, T(2026, 1, 20));
    near(await db.mrr("cus_1", at(2026, 1, 20)), 100);
    expect(await db.movements("cus_1")).toEqual([
      { at: J1, kind: "new", amount: 100 },
      { at: A15, kind: "churn", amount: -100 },
    ]);
    db.close();
  });

  it("unpaid subscription: MRR stops where the last paid period ends; past_due keeps it", async () => {
    const a = new Acct();
    a.customer("cus_1");
    a.customer("cus_2");
    const A = a.price("price_a", 10000, "month");
    for (const [cus, sub, status] of [
      ["cus_1", "sub_1", "unpaid"],
      ["cus_2", "sub_2", "past_due"],
    ] as const) {
      a.sub(sub, cus, [{ id: `si_${sub}`, price: A, quantity: 1 }], { status });
      a.invoice(`in_a_${sub}`, cus, sub, "paid", J1, [
        a.line({ sub, item: `si_${sub}`, price: A, amount: 10000, start: J1, end: F1 }),
      ]);
      a.invoice(`in_b_${sub}`, cus, sub, "open", F1, [
        a.line({ sub, item: `si_${sub}`, price: A, amount: 10000, start: F1, end: M1 }),
      ]);
    }
    const db = await open(a, T(2026, 2, 20));
    near(await db.mrr("cus_1", at(2026, 1, 20)), 100);
    near(await db.mrr("cus_1", at(2026, 2, 10)), 0);
    near(await db.mrr("cus_2", at(2026, 2, 10)), 100);
    db.close();
  });
});
