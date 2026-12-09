import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A simulated Stripe account: subscriptions with trials, discounts, plan and seat changes with
 * prorations, cancellations, reactivations, several currencies, inclusive tax and metered items,
 * written as the API objects and events Stripe serves, together with the MRR every subscription
 * runs at over time, kept from the simulation's own plan state rather than from the objects.
 */

export type Json = Record<string, unknown>;

export type Kind =
  | "customer"
  | "product"
  | "price"
  | "subscription"
  | "invoice"
  | "invoiceitem"
  | "charge"
  | "refund"
  | "balance_transaction";

interface Version {
  at: number;
  body: Json | null;
}

export interface TruthSpan {
  customer: string;
  subscription: string;
  currency: string;
  from: number;
  to: number;
  rate: number;
}

export interface Ledger {
  currency: string;
  at: number;
  category: "charge" | "refund";
  amount: number;
}

export interface Account {
  versions: Map<string, { kind: Kind; id: string; versions: Version[] }>;
  events: { id: string; type: string; created: number; object: Json }[];
  truth: TruthSpan[];
  ledger: Ledger[];
  start: number;
  end: number;
}

const DAY = 86_400;

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Adds months to an instant the way a billing cycle anchored on day anchorDay does. */
export function addMonths(at: number, months: number, anchorDay: number): number {
  const d = new Date(at * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Math.floor(
    Date.UTC(
      y,
      m,
      Math.min(anchorDay, last),
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
    ) / 1000,
  );
}

interface PriceSpec {
  id: string;
  product: string;
  currency: string;
  unit: number;
  interval: "month" | "year" | "week";
  count: number;
  metered?: boolean;
}

const PRODUCTS = [
  { id: "prod_starter", name: "Starter" },
  { id: "prod_growth", name: "Growth" },
  { id: "prod_scale", name: "Scale" },
  { id: "prod_seats", name: "Extra seats" },
  { id: "prod_api", name: "API calls" },
];

export const CURRENCIES: Record<string, { factor: number; usd: number }> = {
  usd: { factor: 1, usd: 1 },
  eur: { factor: 1, usd: 1.08 },
  gbp: { factor: 1, usd: 1.27 },
  jpy: { factor: 150, usd: 0.0067 },
};

function prices(): PriceSpec[] {
  const out: PriceSpec[] = [];
  for (const [currency, { factor }] of Object.entries(CURRENCIES)) {
    const minor = (usd: number) => (currency === "jpy" ? Math.round(usd * factor) : usd * 100);
    out.push(
      {
        id: `price_starter_m_${currency}`,
        product: "prod_starter",
        currency,
        unit: minor(29),
        interval: "month",
        count: 1,
      },
      {
        id: `price_starter_y_${currency}`,
        product: "prod_starter",
        currency,
        unit: minor(290),
        interval: "year",
        count: 1,
      },
      {
        id: `price_growth_m_${currency}`,
        product: "prod_growth",
        currency,
        unit: minor(99),
        interval: "month",
        count: 1,
      },
      {
        id: `price_growth_q_${currency}`,
        product: "prod_growth",
        currency,
        unit: minor(270),
        interval: "month",
        count: 3,
      },
      {
        id: `price_scale_m_${currency}`,
        product: "prod_scale",
        currency,
        unit: minor(399),
        interval: "month",
        count: 1,
      },
      {
        id: `price_seats_m_${currency}`,
        product: "prod_seats",
        currency,
        unit: minor(12),
        interval: "month",
        count: 1,
      },
      {
        id: `price_seats_w_${currency}`,
        product: "prod_seats",
        currency,
        unit: minor(3),
        interval: "week",
        count: 1,
      },
      {
        id: `price_api_m_${currency}`,
        product: "prod_api",
        currency,
        unit: 1,
        interval: "month",
        count: 1,
        metered: true,
      },
    );
  }
  return out;
}

const monthsOf = (p: PriceSpec) =>
  p.interval === "month" ? p.count : p.interval === "year" ? 12 * p.count : (p.count * 12) / 52;

const periodEnd = (p: PriceSpec, start: number, anchorDay: number) =>
  p.interval === "week" ? start + 7 * DAY * p.count : addMonths(start, monthsOf(p), anchorDay);

export interface SimOptions {
  seed?: number;
  customers?: number;
  /** The chance, each billing period, that a subscription cancels at once, and again at period end. */
  cancel?: number;
  /** The chance, each billing period, of a plan or seat change part way through it. */
  change?: number;
  /** Sign-ups grow over time instead of arriving evenly over the first 85% of the range. */
  growing?: boolean;
  start?: number;
  end?: number;
}

/** Simulates an account from start to end; objects and events carry the instant they changed. */
export function simulate(options: SimOptions = {}): Account {
  const seed = options.seed ?? 7;
  const start = options.start ?? Date.UTC(2025, 0, 1) / 1000;
  const end = options.end ?? Date.UTC(2026, 10, 30) / 1000;
  const count = options.customers ?? 60;
  const cancelRate = options.cancel ?? 0.07;
  const changeRate = options.change ?? 0.18;
  const account: Account = { versions: new Map(), events: [], truth: [], ledger: [], start, end };
  let serial = 0;
  const id = (prefix: string) => `${prefix}_${(++serial).toString(36).padStart(6, "0")}`;
  const put = (kind: Kind, oid: string, at: number, body: Json | null, eventType?: string) => {
    const key = `${kind}:${oid}`;
    let entry = account.versions.get(key);
    if (entry === undefined) {
      entry = { kind, id: oid, versions: [] };
      account.versions.set(key, entry);
    }
    entry.versions.push({ at, body: body === null ? null : structuredClone(body) });
    if (eventType !== undefined) {
      account.events.push({
        id: id("evt"),
        type: eventType,
        created: at,
        object: body === null ? { id: oid, object: kind, deleted: true } : structuredClone(body),
      });
    }
  };
  const catalog = prices();
  for (const p of PRODUCTS) {
    put(
      "product",
      p.id,
      start - 30 * DAY,
      {
        id: p.id,
        object: "product",
        name: p.name,
        active: true,
        created: start - 30 * DAY,
        metadata: {},
      },
      "product.created",
    );
  }
  for (const p of catalog) {
    put(
      "price",
      p.id,
      start - 30 * DAY,
      {
        id: p.id,
        object: "price",
        active: true,
        billing_scheme: "per_unit",
        created: start - 30 * DAY,
        currency: p.currency,
        product: p.product,
        type: "recurring",
        recurring: {
          interval: p.interval,
          interval_count: p.count,
          usage_type: p.metered ? "metered" : "licensed",
        },
        unit_amount: p.unit,
        unit_amount_decimal: String(p.unit),
        tax_behavior: "unspecified",
        nickname: null,
        lookup_key: null,
        metadata: {},
      },
      "price.created",
    );
  }
  put(
    "product",
    "prod_legacy",
    start,
    {
      id: "prod_legacy",
      object: "product",
      name: "Legacy",
      active: false,
      created: start,
      metadata: {},
    },
    "product.created",
  );
  put("product", "prod_legacy", end - 10 * DAY, null, "product.deleted");
  const price = (pid: string) => catalog.find((p) => p.id === pid) as PriceSpec;
  const money = (currency: string, minor: number) => minor / (currency === "jpy" ? 1 : 100);

  const settle = (
    customer: string,
    currency: string,
    invoice: string,
    amount: number,
    at: number,
    rnd: () => number,
  ) => {
    if (amount <= 0) return;
    const charge = id("ch");
    const txn = id("txn");
    const rate = CURRENCIES[currency]?.usd ?? 1;
    const usd = currency === "usd" ? amount : Math.round(money(currency, amount) * rate * 100);
    const fee = Math.round(usd * 0.029) + 30;
    put("balance_transaction", txn, at, {
      id: txn,
      object: "balance_transaction",
      amount: usd,
      fee,
      net: usd - fee,
      currency: "usd",
      exchange_rate: currency === "usd" ? null : rate,
      type: "charge",
      reporting_category: "charge",
      source: charge,
      created: at,
      available_on: at + 2 * DAY,
      description: null,
    });
    account.ledger.push({ currency: "usd", at, category: "charge", amount: usd });
    const body: Json = {
      id: charge,
      object: "charge",
      amount,
      amount_captured: amount,
      amount_refunded: 0,
      currency,
      customer,
      paid: true,
      captured: true,
      refunded: false,
      disputed: false,
      status: "succeeded",
      created: at,
      balance_transaction: txn,
      payment_intent: id("pi"),
      failure_code: null,
      description: `Invoice ${invoice}`,
      payment_method_details: { type: "card" },
      billing_details: {
        address: {
          country:
            currency === "usd"
              ? "US"
              : currency === "eur"
                ? "DE"
                : currency === "gbp"
                  ? "GB"
                  : "JP",
        },
      },
      metadata: {},
    };
    put("charge", charge, at, body, "charge.succeeded");
    if (rnd() < 0.06) {
      const later = at + Math.floor(rnd() * 10 * DAY) + 3600;
      if (later > end) return;
      const part = rnd() < 0.5 ? amount : Math.floor(amount / 2);
      const refund = id("re");
      const rtxn = id("txn");
      const rusd = currency === "usd" ? part : Math.round(money(currency, part) * rate * 100);
      put(
        "refund",
        refund,
        later,
        {
          id: refund,
          object: "refund",
          amount: part,
          charge,
          currency,
          created: later,
          status: "succeeded",
          reason: "requested_by_customer",
          balance_transaction: rtxn,
          payment_intent: body.payment_intent,
          metadata: {},
        },
        "refund.created",
      );
      put("balance_transaction", rtxn, later, {
        id: rtxn,
        object: "balance_transaction",
        amount: -rusd,
        fee: 0,
        net: -rusd,
        currency: "usd",
        exchange_rate: currency === "usd" ? null : rate,
        type: "refund",
        reporting_category: "refund",
        source: refund,
        created: later,
        available_on: later,
        description: null,
      });
      account.ledger.push({ currency: "usd", at: later, category: "refund", amount: -rusd });
      put(
        "charge",
        charge,
        later,
        { ...body, amount_refunded: part, refunded: part === amount },
        "charge.refunded",
      );
    }
  };

  for (let c = 0; c < count; c++) {
    const rnd = random(seed * 1000 + c);
    const currency = ["usd", "usd", "usd", "eur", "gbp", "jpy"][Math.floor(rnd() * 6)] as string;
    const inclusiveTax = currency === "eur" && rnd() < 0.5;
    const customer = id("cus");
    let at =
      start +
      Math.floor((options.growing ? Math.sqrt(rnd()) * 0.97 : rnd() * 0.85) * (end - start));
    const customerBody: Json = {
      id: customer,
      object: "customer",
      email: `customer${c}@example.com`,
      name: `Customer ${c}`,
      description: null,
      currency,
      created: at,
      delinquent: false,
      livemode: false,
      address: {
        country:
          currency === "usd" ? "US" : currency === "eur" ? "DE" : currency === "gbp" ? "GB" : "JP",
      },
      metadata: {},
    };
    put("customer", customer, at, customerBody, "customer.created");
    let subscriptions = 0;
    while (at < end && subscriptions < 3) {
      subscriptions++;
      const sub = id("sub");
      const plans = [
        `price_starter_m_${currency}`,
        `price_starter_y_${currency}`,
        `price_growth_m_${currency}`,
        `price_growth_q_${currency}`,
        `price_scale_m_${currency}`,
      ];
      let base = plans[Math.floor(rnd() * plans.length)] as string;
      const items: { id: string; price: string; quantity: number; created: number }[] = [
        { id: id("si"), price: base, quantity: 1, created: at },
      ];
      const weekly = rnd() < 0.08;
      if (!weekly && price(base).interval === "month" && price(base).count === 1 && rnd() < 0.35) {
        items.push({
          id: id("si"),
          price: `price_seats_m_${currency}`,
          quantity: 1 + Math.floor(rnd() * 8),
          created: at,
        });
      }
      if (weekly) {
        base = `price_seats_w_${currency}`;
        items[0] = {
          id: items[0]?.id ?? id("si"),
          price: base,
          quantity: 2 + Math.floor(rnd() * 5),
          created: at,
        };
      }
      const metered =
        !weekly && price(base).interval === "month" && price(base).count === 1 && rnd() < 0.15;
      if (metered)
        items.push({ id: id("si"), price: `price_api_m_${currency}`, quantity: 0, created: at });
      const roll = rnd();
      const coupon =
        roll < 0.12
          ? { kind: "forever", percent: 20, until: Infinity }
          : roll < 0.2
            ? {
                kind: "repeating",
                percent: 50,
                until: addMonths(at, 3, new Date(at * 1000).getUTCDate()),
              }
            : roll < 0.26
              ? { kind: "once", amountOff: currency === "jpy" ? 1500 : 1000, used: false }
              : undefined;
      const trial = rnd() < 0.3 ? 14 * DAY : 0;
      const created = at;
      const anchor = at + trial;
      const anchorDay = new Date(anchor * 1000).getUTCDate();
      let status = trial > 0 ? "trialing" : "active";
      let endedAt: number | null = null;
      let canceledAt: number | null = null;
      let cancelAtPeriodEnd = false;
      const pendingItems: Json[] = [];
      const lineRates = new Map<string, number>();
      const subBody = (now: number, periodStart: number, periodEndAt: number): Json => ({
        id: sub,
        object: "subscription",
        customer,
        status,
        currency,
        created,
        start_date: created,
        collection_method: "charge_automatically",
        trial_start: trial > 0 ? created : null,
        trial_end: trial > 0 ? anchor : null,
        cancel_at: cancelAtPeriodEnd ? periodEndAt : null,
        cancel_at_period_end: cancelAtPeriodEnd,
        canceled_at: canceledAt,
        ended_at: endedAt,
        cancellation_details: {
          reason: endedAt !== null ? "cancellation_requested" : null,
          feedback: null,
          comment: null,
        },
        discounts: [],
        metadata: {},
        livemode: false,
        items: {
          object: "list",
          data: items.map((it) => ({
            id: it.id,
            object: "subscription_item",
            created: it.created,
            quantity: it.quantity,
            subscription: sub,
            current_period_start: periodStart,
            current_period_end: periodEndAt,
            price: {
              id: it.price,
              object: "price",
              currency,
              product: price(it.price).product,
              type: "recurring",
              unit_amount: price(it.price).unit,
              unit_amount_decimal: String(price(it.price).unit),
              recurring: {
                interval: price(it.price).interval,
                interval_count: price(it.price).count,
                usage_type: price(it.price).metered ? "metered" : "licensed",
              },
            },
          })),
          has_more: false,
          total_count: items.length,
        },
        _now: now,
      });
      const putSub = (now: number, ps: number, pe: number, type: string) => {
        const body = subBody(now, ps, pe);
        delete body._now;
        put("subscription", sub, now, body, type);
      };
      const discountOf = (amount: number, periodStartAt: number, first: boolean) => {
        if (coupon === undefined || amount <= 0) return 0;
        if ("percent" in coupon && coupon.percent !== undefined) {
          return periodStartAt < coupon.until ? Math.round((amount * coupon.percent) / 100) : 0;
        }
        if (coupon.kind === "once" && first && !coupon.used)
          return Math.min(amount, coupon.amountOff ?? 0);
        return 0;
      };
      const tax = (net: number) => (inclusiveTax ? Math.round((net * 20) / 120) : 0);
      let billedLater: { before: number; spans: TruthSpan[] } | undefined;
      const truthSpan = (from: number, to: number, rate: number) => {
        if (to <= from) return;
        const span = { customer, subscription: sub, currency, from, to, rate };
        account.truth.push(span);
        billedLater?.spans.push(span);
      };
      const invoice = (
        now: number,
        reason: string,
        lines: Json[],
        periodStartAt: number,
        periodEndAt: number,
        state: "paid" | "void" | "open" | "uncollectible",
      ) => {
        const inv = id("in");
        for (const l of lines) l.invoice = inv;
        const subtotal = lines.reduce((s, l) => s + (l.amount as number), 0);
        const disc = lines.reduce(
          (s, l) => s + ((l.discount_amounts as { amount: number }[])[0]?.amount ?? 0),
          0,
        );
        const exclusive = 0;
        const total = subtotal - disc + exclusive;
        const paid = state === "paid" && total > 0;
        const body: Json = {
          id: inv,
          object: "invoice",
          customer,
          status: state === "paid" && total <= 0 ? "paid" : state,
          billing_reason: reason,
          collection_method: "charge_automatically",
          currency,
          number: `HM-${serial}`,
          created: now,
          period_start: periodStartAt,
          period_end: periodEndAt,
          subtotal,
          total_excluding_tax:
            total -
            lines.reduce((s, l) => s + ((l.taxes as { amount: number }[])[0]?.amount ?? 0), 0),
          total,
          amount_due: total,
          amount_paid: paid || state === "paid" ? total : 0,
          amount_remaining: state === "paid" ? 0 : total,
          parent: {
            type: "subscription_details",
            subscription_details: { subscription: sub, metadata: {} },
          },
          status_transitions: {
            finalized_at: now,
            paid_at: state === "paid" ? now : null,
            voided_at: state === "void" ? now : null,
          },
          lines: { object: "list", data: lines, has_more: false, total_count: lines.length },
          metadata: {},
        };
        put("invoice", inv, now, body, "invoice.created");
        if (state === "paid") settle(customer, currency, inv, total, now + 60, rnd);
        return inv;
      };
      const regularLine = (
        it: { id: string; price: string; quantity: number },
        ps: number,
        pe: number,
        first: boolean,
        inTrial: boolean,
      ) => {
        const p = price(it.price);
        const amount = inTrial ? 0 : p.unit * it.quantity;
        const discount = inTrial ? 0 : discountOf(amount, ps, first);
        const net = amount - discount;
        const lineId = id("il");
        const rate = money(currency, net - tax(net)) / monthsOf(p);
        lineRates.set(lineId, rate);
        return {
          line: {
            id: lineId,
            object: "line_item",
            amount,
            currency,
            description: `${it.quantity} × ${p.product}`,
            discount_amounts: discount > 0 ? [{ amount: discount, discount: "di_sim" }] : [],
            discountable: true,
            discounts: [],
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                subscription: sub,
                subscription_item: it.id,
                proration: false,
                proration_details: { credited_items: null },
                invoice_item: null,
              },
            },
            period: { start: ps, end: pe },
            pricing: {
              type: "price_details",
              price_details: { price: it.price, product: p.product },
              unit_amount_decimal: String(p.unit),
            },
            quantity: it.quantity,
            quantity_decimal: String(it.quantity),
            taxes:
              inclusiveTax && net > 0
                ? [
                    {
                      amount: tax(net),
                      tax_behavior: "inclusive",
                      taxability_reason: "standard_rated",
                      type: "tax_rate_details",
                    },
                  ]
                : [],
          } as Json,
          rate,
          id: lineId,
        };
      };
      const meteredLine = (it: { id: string; price: string }, ps: number, pe: number) => {
        const p = price(it.price);
        const usage = Math.floor(rnd() * 5000);
        return {
          id: id("il"),
          object: "line_item",
          amount: p.unit * usage,
          currency,
          description: "API calls",
          discount_amounts: [],
          discountable: true,
          discounts: [],
          parent: {
            type: "subscription_item_details",
            subscription_item_details: {
              subscription: sub,
              subscription_item: it.id,
              proration: false,
              proration_details: { credited_items: null },
              invoice_item: null,
            },
          },
          period: { start: ps, end: pe },
          pricing: {
            type: "price_details",
            price_details: { price: it.price, product: p.product },
            unit_amount_decimal: String(p.unit),
          },
          quantity: usage,
          quantity_decimal: String(usage),
          taxes: [],
        } as Json;
      };
      let ps = created;
      let pe = trial > 0 ? anchor : periodEnd(price(base), created, anchorDay);
      let first = true;
      putSub(created, ps, pe, "customer.subscription.created");
      const current = new Map<string, { line: string; rate: number }>();
      let previousPeriod: [number, number] | undefined;
      let previousCounts = true;
      while (true) {
        const inTrial = trial > 0 && ps < anchor;
        const roll = rnd();
        const state: "paid" | "void" | "open" | "uncollectible" = inTrial
          ? "paid"
          : roll < 0.03
            ? "void"
            : roll < 0.05
              ? "uncollectible"
              : pe > end
                ? rnd() < 0.5
                  ? "open"
                  : "paid"
                : "paid";
        const invoiceAt = first ? ps : ps + 3600;
        if (billedLater !== undefined && invoiceAt <= end && state !== "paid" && state !== "open") {
          for (const span of billedLater.spans) span.rate = billedLater.before;
        }
        billedLater = undefined;
        if (invoiceAt > end) {
          for (const it of items) {
            const p = price(it.price);
            if (p.metered) continue;
            const was = current.get(it.id);
            if (was !== undefined && previousCounts && ps < end) truthSpan(ps, end, was.rate);
          }
          break;
        }
        const lines: Json[] = [];
        current.clear();
        for (const it of items) {
          const p = price(it.price);
          if (p.metered) continue;
          const made = regularLine(it, ps, pe, first, inTrial);
          lines.push(made.line);
          current.set(it.id, { line: made.id, rate: made.rate });
        }
        for (const pending of pendingItems.splice(0)) {
          const iiId = pending.id as string;
          const p = price(
            (pending.pricing as { price_details: { price: string } }).price_details.price,
          );
          lines.push({
            id: id("il"),
            object: "line_item",
            amount: pending.amount,
            currency,
            description: pending.description,
            discount_amounts: [],
            discountable: false,
            discounts: [],
            parent: {
              type: "subscription_item_details",
              subscription_item_details: {
                subscription: sub,
                subscription_item: (
                  pending.parent as { subscription_details: { subscription_item: string } }
                ).subscription_details.subscription_item,
                proration: true,
                proration_details: { credited_items: null },
                invoice_item: iiId,
              },
            },
            period: pending.period,
            pricing: {
              type: "price_details",
              price_details: { price: p.id, product: p.product },
              unit_amount_decimal: null,
            },
            quantity: pending.quantity,
            quantity_decimal: String(pending.quantity),
            taxes: [],
          });
        }
        if (metered && previousPeriod !== undefined) {
          const it = items.find((i) => price(i.price).metered);
          if (it !== undefined) lines.push(meteredLine(it, previousPeriod[0], previousPeriod[1]));
        }
        const inv = invoice(
          invoiceAt,
          first ? "subscription_create" : "subscription_cycle",
          lines,
          ps,
          pe,
          state,
        );
        for (const l of lines) {
          const ii = (l.parent as { subscription_item_details: { invoice_item: string | null } })
            .subscription_item_details.invoice_item;
          if (ii !== null) {
            const v = account.versions.get(`invoiceitem:${ii}`)?.versions.at(-1)?.body;
            if (v) put("invoiceitem", ii, invoiceAt, { ...v, invoice: inv }, "invoiceitem.updated");
          }
        }
        if (coupon?.kind === "once" && !inTrial) coupon.used = true;
        first = false;
        if (inTrial) status = "active";
        const counts = state === "paid" || state === "open";
        let rates = [...current.values()].reduce((s, x) => s + x.rate, 0);
        let cursor = ps;
        if (counts && !inTrial && rnd() < changeRate && pe - ps > 2 * DAY) {
          const d = ps + DAY + Math.floor(rnd() * (pe - ps - 2 * DAY));
          if (d < end) {
            const target =
              items.find((it) => !price(it.price).metered && price(it.price).interval !== "week") ??
              items[0];
            if (target !== undefined && !price(target.price).metered) {
              const old = { ...target };
              const p0 = price(old.price);
              const seats = p0.product === "prod_seats";
              const ladder = [
                `price_starter_m_${currency}`,
                `price_growth_m_${currency}`,
                `price_scale_m_${currency}`,
              ];
              const next =
                seats || p0.interval !== "month" || p0.count !== 1
                  ? {
                      price: old.price,
                      quantity: Math.max(1, old.quantity + (rnd() < 0.6 ? 2 : -1)),
                    }
                  : {
                      price: ladder[
                        (ladder.indexOf(old.price) + (rnd() < 0.7 ? 1 : 2)) % 3
                      ] as string,
                      quantity: old.quantity,
                    };
              const p1 = price(next.price);
              const frac = (pe - d) / (pe - ps);
              const oldGross = p0.unit * old.quantity;
              const oldNet = oldGross - discountOf(oldGross, ps, false);
              const newGross = p1.unit * next.quantity;
              const newNet = newGross - discountOf(newGross, ps, false);
              const credit = -Math.round(oldNet * frac);
              const debit = Math.round(newNet * frac);
              const was = current.get(target.id);
              truthSpan(cursor, d, rates);
              cursor = d;
              target.price = next.price;
              target.quantity = next.quantity;
              current.delete(target.id);
              const newRate = money(currency, newNet - tax(newNet)) / monthsOf(p1);
              rates = rates - (was?.rate ?? 0) + newRate;
              const prorationLine = (
                amount: number,
                p: PriceSpec,
                qty: number,
                credited: string | undefined,
                ii: string | null,
              ): Json => ({
                id: id("il"),
                object: "line_item",
                amount,
                currency,
                description:
                  amount < 0 ? `Unused time on ${p.product}` : `Remaining time on ${p.product}`,
                discount_amounts: [],
                discountable: false,
                discounts: [],
                parent: {
                  type: "subscription_item_details",
                  subscription_item_details: {
                    subscription: sub,
                    subscription_item: target.id,
                    proration: true,
                    proration_details: {
                      credited_items:
                        credited === undefined
                          ? null
                          : { invoice: "in_prior", invoice_line_items: [credited] },
                    },
                    invoice_item: ii,
                  },
                },
                period: { start: d, end: pe },
                pricing: {
                  type: "price_details",
                  price_details: { price: p.id, product: p.product },
                  unit_amount_decimal: null,
                },
                quantity: qty,
                quantity_decimal: String(qty),
                taxes:
                  inclusiveTax && amount !== 0
                    ? [
                        {
                          amount: tax(amount),
                          tax_behavior: "inclusive",
                          taxability_reason: "standard_rated",
                          type: "tax_rate_details",
                        },
                      ]
                    : [],
              });
              putSub(d, ps, pe, "customer.subscription.updated");
              if (rnd() < 0.7 || inclusiveTax) {
                const lines2 = [
                  prorationLine(credit, p0, old.quantity, was?.line, id("ii")),
                  prorationLine(debit, p1, next.quantity, undefined, id("ii")),
                ];
                invoice(d, "subscription_update", lines2, d, pe, "paid");
              } else {
                for (const [amount, p, qty] of [
                  [credit, p0, old.quantity],
                  [debit, p1, next.quantity],
                ] as const) {
                  const ii = id("ii");
                  const body: Json = {
                    id: ii,
                    object: "invoiceitem",
                    amount,
                    currency,
                    customer,
                    date: d,
                    description: amount < 0 ? "Unused time" : "Remaining time",
                    discountable: false,
                    discounts: [],
                    invoice: null,
                    proration: true,
                    period: { start: d, end: pe },
                    parent: {
                      type: "subscription_details",
                      subscription_details: { subscription: sub, subscription_item: target.id },
                    },
                    pricing: {
                      type: "price_details",
                      price_details: { price: p.id, product: p.product },
                      unit_amount_decimal: String(p.unit),
                    },
                    quantity: qty,
                    quantity_decimal: String(qty),
                    metadata: {},
                  };
                  put("invoiceitem", ii, d, body, "invoiceitem.created");
                  pendingItems.push(body);
                }
                billedLater = { before: rates + (was?.rate ?? 0) - newRate, spans: [] };
              }
            }
          }
        }
        const cancel = rnd();
        if (!inTrial && cancel < cancelRate) {
          const d = cursor + Math.floor(rnd() * (pe - cursor));
          if (d < end) {
            truthSpan(cursor, d, counts ? rates : 0);
            status = "canceled";
            endedAt = d;
            canceledAt = d;
            putSub(d, ps, pe, "customer.subscription.deleted");
            at = d;
            break;
          }
        }
        if (cancel > 1 - cancelRate && !inTrial) {
          const asked = cursor + Math.floor(rnd() * (pe - cursor));
          if (asked < end) {
            cancelAtPeriodEnd = true;
            canceledAt = asked;
            putSub(asked, ps, pe, "customer.subscription.updated");
            truthSpan(cursor, Math.min(pe, end), counts ? rates : 0);
            if (pe <= end) {
              status = "canceled";
              endedAt = pe;
              putSub(pe, ps, pe, "customer.subscription.deleted");
            }
            at = pe;
            break;
          }
        }
        truthSpan(cursor, Math.min(pe, end), counts ? rates : 0);
        if (pe >= end) break;
        previousPeriod = [ps, pe];
        previousCounts = counts;
        ps = pe;
        pe = periodEnd(price(base), ps, anchorDay);
        if (items[0] !== undefined) pe = periodEnd(price(items[0].price), ps, anchorDay);
        putSub(ps, ps, pe, "customer.subscription.updated");
      }
      if (endedAt === null) break;
      if (rnd() < 0.6) break;
      at = at + Math.floor(rnd() * 120 * DAY) + DAY;
    }
  }
  account.events.sort((a, b) => a.created - b.created);
  return account;
}

/** The objects of a kind as they stood at instant at, newest first as Stripe lists them. */
export function objectsAt(account: Account, kind: Kind, at: number): Json[] {
  const out: Json[] = [];
  for (const entry of account.versions.values()) {
    if (entry.kind !== kind) continue;
    const version = entry.versions.filter((v) => v.at <= at).at(-1);
    if (version?.body) out.push(version.body);
  }
  const created = (o: Json) => (typeof o.created === "number" ? o.created : (o.date as number));
  return out.sort((a, b) => created(b) - created(a) || String(b.id).localeCompare(String(a.id)));
}

/** MRR by customer and currency at instant t, from the simulation's own plan state. */
export function truthAt(account: Account, t: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of account.truth) {
    if (s.from <= t && t < s.to)
      out.set(
        `${s.customer}|${s.currency}`,
        (out.get(`${s.customer}|${s.currency}`) ?? 0) + s.rate,
      );
  }
  return out;
}

export interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
}

export interface FakeStripe {
  origin: string;
  requests: Request[];
  /** The instant the account is served at. */
  at: number;
  /** Answers a request instead of the account, when it returns a reply. */
  fault?: (
    request: Request,
    nth: number,
  ) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined;
  close(): Promise<void>;
}

const LIST_PATHS: Record<string, Kind> = {
  customers: "customer",
  products: "product",
  prices: "price",
  subscriptions: "subscription",
  invoices: "invoice",
  invoiceitems: "invoiceitem",
  charges: "charge",
  refunds: "refund",
  balance_transactions: "balance_transaction",
};

/** Serves an account over HTTP the way the Stripe API pages, filters and expands it. */
export async function serveAccount(
  account: Account,
  at = account.end,
  /** How many subscription items and invoice lines a listed object carries before has_more. */
  embed = 10,
): Promise<FakeStripe> {
  const fake: FakeStripe = { origin: "", requests: [], at, close: async () => {} };
  const cut = (o: Json, field: string): Json => {
    const list = o[field] as { data: Json[] } | undefined;
    if (list === undefined) return o;
    return {
      ...o,
      [field]: {
        object: "list",
        data: list.data.slice(0, embed),
        has_more: list.data.length > embed,
      },
    };
  };
  const page = (items: Json[], query: URLSearchParams, shape: (o: Json) => Json = (o) => o) => {
    const limit = Math.min(100, Number(query.get("limit") ?? 10));
    const createdOf = (o: Json) => (typeof o.created === "number" ? o.created : (o.date as number));
    let rows = items;
    const lte = query.get("created[lte]");
    const gte = query.get("created[gte]");
    if (lte !== null) rows = rows.filter((o) => createdOf(o) <= Number(lte));
    if (gte !== null) rows = rows.filter((o) => createdOf(o) >= Number(gte));
    const after = query.get("starting_after");
    if (after !== null) {
      const i = rows.findIndex((o) => o.id === after);
      if (i === -1)
        return {
          status: 400,
          body: {
            error: {
              type: "invalid_request_error",
              code: "resource_missing",
              message: `No such object: '${after}'`,
            },
          },
        };
      rows = rows.slice(i + 1);
    }
    return {
      status: 200,
      body: {
        object: "list",
        data: rows.slice(0, limit).map(shape),
        has_more: rows.length > limit,
        url: "",
      },
    };
  };
  const answer = (method: string, url: URL): { status: number; body: unknown } => {
    if (method !== "GET") return { status: 405, body: { error: { message: "read only" } } };
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1")
      return { status: 404, body: { error: { message: "Unrecognized request URL" } } };
    const name = parts[1] ?? "";
    if (name === "events") {
      const type = url.searchParams.get("type");
      const events = account.events
        .filter((e) => e.created <= fake.at)
        .filter(
          (e) =>
            type === null ||
            (type.endsWith(".*") ? e.type.startsWith(type.slice(0, -1)) : e.type === type),
        )
        .map((e) => ({
          id: e.id,
          object: "event",
          type: e.type,
          created: e.created,
          data: { object: e.object },
          api_version: "2026-11-18.endive",
        }))
        .reverse();
      return page(events, url.searchParams);
    }
    if (name === "subscription_items") {
      const sub = objectsAt(account, "subscription", fake.at).find(
        (s) => s.id === url.searchParams.get("subscription"),
      );
      if (sub === undefined)
        return { status: 404, body: { error: { message: "No such subscription" } } };
      return page((sub.items as { data: Json[] }).data, url.searchParams);
    }
    const kind = LIST_PATHS[name];
    if (kind === undefined)
      return { status: 404, body: { error: { message: "Unrecognized request URL" } } };
    let objects = objectsAt(account, kind, fake.at);
    if (name === "invoices" && parts[3] === "lines") {
      const inv = objects.find((o) => o.id === parts[2]);
      if (inv === undefined)
        return { status: 404, body: { error: { message: "No such invoice" } } };
      return page((inv.lines as { data: Json[] }).data, url.searchParams);
    }
    const shape = (o: Json) =>
      kind === "subscription" ? cut(o, "items") : kind === "invoice" ? cut(o, "lines") : o;
    if (parts[2] !== undefined) {
      const found = objects.find((o) => o.id === parts[2]);
      if (found !== undefined) return { status: 200, body: shape(found) };
      const gone = account.versions.get(`${kind}:${parts[2]}`);
      if (gone !== undefined && (kind === "customer" || kind === "product" || kind === "price")) {
        return { status: 200, body: { id: parts[2], object: kind, deleted: true } };
      }
      return {
        status: 404,
        body: {
          error: {
            type: "invalid_request_error",
            code: "resource_missing",
            message: `No such ${kind}: '${parts[2]}'`,
          },
        },
      };
    }
    if (kind === "price") {
      const archived = url.searchParams.get("active") === "false";
      objects = objects.filter((o) => (o.active === false) === archived);
    }
    if (kind === "subscription" && url.searchParams.get("status") !== "all") {
      objects = objects.filter((o) => o.status !== "canceled");
    }
    return page(objects, url.searchParams, shape);
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const request: Request = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
    };
    fake.requests.push(request);
    const fault = fake.fault?.(request, fake.requests.length);
    const reply = fault ?? answer(request.method, url);
    res.writeHead(reply.status, {
      "content-type": "application/json",
      date: new Date(fake.at * 1000).toUTCString(),
      ...(fault?.headers ?? {}),
    });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise((resolve) => server.close(() => resolve()));
  return fake;
}
