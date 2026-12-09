import { STRIPE_TABLES, type StripeTable } from "../spec/index.js";

const ZERO_DECIMAL = [
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
];

const THREE_DECIMAL = ["bhd", "jod", "kwd", "omr", "tnd"];

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

const text = (path: string, from = "body") => `json_extract_string(${from}, '$.${path}')`;
const int = (path: string, from = "body") => `TRY_CAST(${text(path, from)} AS BIGINT)`;
const bool = (path: string, from = "body") => `TRY_CAST(${text(path, from)} AS BOOLEAN)`;
const instant = (path: string, from = "body") => `to_timestamp(${int(path, from)})`;
const json = (path: string, from = "body") => `CAST(json_extract(${from}, '$.${path}') AS VARCHAR)`;
const money = (path: string, currency: string, from = "body") =>
  `hm_money(${int(path, from)}, ${currency})`;

/** The Stripe object kinds a mirror holds, as each object's "object" field names it. */
export const STRIPE_KINDS = [
  "customer",
  "product",
  "price",
  "subscription",
  "invoice",
  "invoiceitem",
  "charge",
  "refund",
  "balance_transaction",
] as const;

export type StripeKind = (typeof STRIPE_KINDS)[number];

const of = (kind: StripeKind, objects: string) =>
  `(SELECT id, body FROM ${objects} WHERE kind = '${kind}')`;

/**
 * The statements that define every table of STRIPE_TABLES as a view over objects, a table or view
 * with the columns kind, id and body (the object's JSON).
 */
export function stripeViews(objects: string, syncedAt: string): string[] {
  const views: Record<StripeTable, string> = {
    customers: `SELECT id, ${text("email")} AS email, ${text("name")} AS name,
  ${text("description")} AS description, lower(${text("currency")}) AS currency,
  ${text("address.country")} AS country, ${bool("delinquent")} AS delinquent,
  ${instant("created")} AS created, ${bool("livemode")} AS livemode, ${json("metadata")} AS metadata
FROM ${of("customer", objects)}`,
    products: `SELECT id, ${text("name")} AS name, ${text("description")} AS description,
  ${bool("active")} AS active, ${instant("created")} AS created, ${json("metadata")} AS metadata
FROM ${of("product", objects)}`,
    prices: `SELECT id, ${text("product")} AS product, ${text("nickname")} AS nickname,
  ${text("lookup_key")} AS lookup_key, ${bool("active")} AS active, ${text("type")} AS type,
  lower(${text("currency")}) AS currency,
  hm_money_text(${text("unit_amount_decimal")}, lower(${text("currency")})) AS unit_amount,
  ${text("billing_scheme")} AS billing_scheme, ${text("tiers_mode")} AS tiers_mode,
  ${text("recurring.interval")} AS billing_interval,
  ${int("recurring.interval_count")} AS billing_interval_count,
  ${text("recurring.usage_type")} AS usage_type, ${text("tax_behavior")} AS tax_behavior,
  ${instant("created")} AS created, ${json("metadata")} AS metadata
FROM ${of("price", objects)}`,
    subscriptions: `SELECT id, ${text("customer")} AS customer, ${text("status")} AS status,
  lower(${text("currency")}) AS currency, ${text("collection_method")} AS collection_method,
  ${instant("created")} AS created, ${instant("start_date")} AS start_date,
  ${instant("trial_start")} AS trial_start, ${instant("trial_end")} AS trial_end,
  ${instant("cancel_at")} AS cancel_at, ${bool("cancel_at_period_end")} AS cancel_at_period_end,
  ${instant("canceled_at")} AS canceled_at, ${instant("ended_at")} AS ended_at,
  ${text("cancellation_details.reason")} AS cancellation_reason,
  ${text("cancellation_details.feedback")} AS cancellation_feedback,
  ${json("metadata")} AS metadata
FROM ${of("subscription", objects)}`,
    subscription_items: `SELECT ${text("id", "item")} AS id, s.id AS subscription,
  ${text("customer", "s.body")} AS customer, ${text("price.id", "item")} AS price,
  ${text("price.product", "item")} AS product, ${int("quantity", "item")} AS quantity,
  lower(${text("price.currency", "item")}) AS currency,
  hm_money_text(${text("price.unit_amount_decimal", "item")}, lower(${text("price.currency", "item")})) AS unit_amount,
  ${text("price.recurring.interval", "item")} AS billing_interval,
  ${int("price.recurring.interval_count", "item")} AS billing_interval_count,
  ${text("price.recurring.usage_type", "item")} AS usage_type,
  ${instant("created", "item")} AS created,
  ${instant("current_period_start", "item")} AS current_period_start,
  ${instant("current_period_end", "item")} AS current_period_end
FROM ${of("subscription", objects)} AS s,
  unnest(CAST(json_extract(s.body, '$.items.data') AS JSON[])) AS u(item)`,
    invoices: `SELECT id, ${text("customer")} AS customer,
  ${text("parent.subscription_details.subscription")} AS subscription, ${text("number")} AS number,
  ${text("status")} AS status, ${text("billing_reason")} AS billing_reason,
  ${text("collection_method")} AS collection_method, lower(${text("currency")}) AS currency,
  ${money("subtotal", `lower(${text("currency")})`)} AS subtotal,
  ${money("total_excluding_tax", `lower(${text("currency")})`)} AS total_excluding_tax,
  ${money("total", `lower(${text("currency")})`)} AS total,
  ${money("amount_due", `lower(${text("currency")})`)} AS amount_due,
  ${money("amount_paid", `lower(${text("currency")})`)} AS amount_paid,
  ${money("amount_remaining", `lower(${text("currency")})`)} AS amount_remaining,
  ${instant("created")} AS created, ${instant("period_start")} AS period_start,
  ${instant("period_end")} AS period_end,
  ${instant("status_transitions.finalized_at")} AS finalized_at,
  ${instant("status_transitions.paid_at")} AS paid_at,
  ${instant("status_transitions.voided_at")} AS voided_at, ${json("metadata")} AS metadata
FROM ${of("invoice", objects)}`,
    invoice_lines: `SELECT ${text("id", "line")} AS id, i.id AS invoice,
  ${text("customer", "i.body")} AS customer, ${text("status", "i.body")} AS invoice_status,
  coalesce(${text("parent.subscription_item_details.subscription", "line")},
    ${text("parent.invoice_item_details.subscription", "line")},
    ${text("parent.subscription_details.subscription", "i.body")}) AS subscription,
  ${text("parent.subscription_item_details.subscription_item", "line")} AS subscription_item,
  coalesce(${text("parent.subscription_item_details.invoice_item", "line")},
    ${text("parent.invoice_item_details.invoice_item", "line")}) AS invoice_item,
  ${text("pricing.price_details.price", "line")} AS price,
  ${text("pricing.price_details.product", "line")} AS product,
  coalesce(${bool("parent.subscription_item_details.proration", "line")},
    ${bool("parent.invoice_item_details.proration", "line")}, false) AS proration,
  ${text("description", "line")} AS description, lower(${text("currency", "line")}) AS currency,
  ${instant("period.start", "line")} AS period_start, ${instant("period.end", "line")} AS period_end,
  TRY_CAST(coalesce(${text("quantity_decimal", "line")}, ${text("quantity", "line")}) AS DECIMAL(24,12)) AS quantity,
  ${money("amount", `lower(${text("currency", "line")})`, "line")} AS amount,
  hm_money(coalesce((SELECT sum(TRY_CAST(json_extract_string(d, '$.amount') AS BIGINT))
    FROM unnest(CAST(json_extract(line, '$.discount_amounts') AS JSON[])) AS t(d)), 0),
    lower(${text("currency", "line")})) AS discount,
  hm_money(coalesce((SELECT sum(TRY_CAST(json_extract_string(x, '$.amount') AS BIGINT))
    FROM unnest(CAST(json_extract(line, '$.taxes') AS JSON[])) AS t(x)
    WHERE json_extract_string(x, '$.tax_behavior') = 'inclusive'), 0),
    lower(${text("currency", "line")})) AS inclusive_tax,
  hm_money(coalesce((SELECT sum(TRY_CAST(json_extract_string(x, '$.amount') AS BIGINT))
    FROM unnest(CAST(json_extract(line, '$.taxes') AS JSON[])) AS t(x)
    WHERE json_extract_string(x, '$.tax_behavior') = 'exclusive'), 0),
    lower(${text("currency", "line")})) AS exclusive_tax,
  CAST(coalesce(json_extract(line, '$.parent.subscription_item_details.proration_details.credited_items.invoice_line_items'),
    json_extract(line, '$.parent.invoice_item_details.proration_details.credited_items.invoice_line_items')) AS VARCHAR[]) AS credited_lines
FROM ${of("invoice", objects)} AS i,
  unnest(CAST(json_extract(i.body, '$.lines.data') AS JSON[])) AS u(line)`,
    invoice_items: `SELECT id, ${text("customer")} AS customer, ${text("invoice")} AS invoice,
  ${text("parent.subscription_details.subscription")} AS subscription,
  ${text("parent.subscription_details.subscription_item")} AS subscription_item,
  ${text("pricing.price_details.price")} AS price, ${text("pricing.price_details.product")} AS product,
  coalesce(${bool("proration")}, false) AS proration, ${text("description")} AS description,
  lower(${text("currency")}) AS currency, ${instant("period.start")} AS period_start,
  ${instant("period.end")} AS period_end,
  TRY_CAST(coalesce(${text("quantity_decimal")}, ${text("quantity")}) AS DECIMAL(24,12)) AS quantity,
  ${money("amount", `lower(${text("currency")})`)} AS amount, ${instant("date")} AS created
FROM ${of("invoiceitem", objects)}`,
    charges: `SELECT id, ${text("customer")} AS customer, ${text("payment_intent")} AS payment_intent,
  ${text("status")} AS status, ${bool("paid")} AS paid, ${bool("captured")} AS captured,
  ${bool("refunded")} AS refunded, ${bool("disputed")} AS disputed,
  lower(${text("currency")}) AS currency,
  ${money("amount", `lower(${text("currency")})`)} AS amount,
  ${money("amount_captured", `lower(${text("currency")})`)} AS amount_captured,
  ${money("amount_refunded", `lower(${text("currency")})`)} AS amount_refunded,
  ${text("payment_method_details.type")} AS payment_method_type,
  ${text("billing_details.address.country")} AS country,
  ${text("failure_code")} AS failure_code, ${text("balance_transaction")} AS balance_transaction,
  ${text("description")} AS description, ${instant("created")} AS created,
  ${json("metadata")} AS metadata
FROM ${of("charge", objects)}`,
    refunds: `SELECT id, ${text("charge")} AS charge, ${text("payment_intent")} AS payment_intent,
  ${text("status")} AS status, ${text("reason")} AS reason, lower(${text("currency")}) AS currency,
  ${money("amount", `lower(${text("currency")})`)} AS amount,
  ${text("balance_transaction")} AS balance_transaction, ${instant("created")} AS created,
  ${json("metadata")} AS metadata
FROM ${of("refund", objects)}`,
    balance_transactions: `SELECT id, ${text("type")} AS type,
  ${text("reporting_category")} AS reporting_category, ${text("source")} AS source,
  lower(${text("currency")}) AS currency,
  ${money("amount", `lower(${text("currency")})`)} AS amount,
  ${money("fee", `lower(${text("currency")})`)} AS fee,
  ${money("net", `lower(${text("currency")})`)} AS net,
  TRY_CAST(${text("exchange_rate")} AS DOUBLE) AS exchange_rate,
  ${text("description")} AS description, ${instant("created")} AS created,
  ${instant("available_on")} AS available_on
FROM ${of("balance_transaction", objects)}`,
    mrr_segments: MRR_SEGMENTS,
    mrr_daily: `WITH days AS (
  SELECT CAST(d AS DATE) AS day
  FROM generate_series(
    (SELECT CAST(min(starts_at) AS DATE) FROM mrr_segments),
    CAST(${syncedAt} AS DATE),
    INTERVAL 1 DAY
  ) AS g(d)
),
totals AS (
  SELECT d.day, s.customer, s.currency, s.product, sum(s.mrr) AS mrr
  FROM days AS d JOIN mrr_segments AS s
    ON s.starts_at < CAST(d.day + 1 AS TIMESTAMPTZ)
    AND (s.ends_at IS NULL OR s.ends_at >= CAST(d.day + 1 AS TIMESTAMPTZ))
  GROUP BY d.day, s.customer, s.currency, s.product
  HAVING sum(s.mrr) <> 0
)
SELECT t.day, t.customer, t.currency, t.product, CAST(t.mrr AS DECIMAL(24,6)) AS mrr,
  (SELECT currency FROM hm_settlement) AS converted_currency,
  CAST(round(t.mrr * hm_rate(t.currency, f.rate), 6) AS DECIMAL(24,6)) AS mrr_converted
FROM totals AS t ASOF LEFT JOIN hm_fx AS f
  ON f.currency = t.currency AND f.at < CAST(t.day + 1 AS TIMESTAMPTZ)`,
    mrr_movements: MRR_MOVEMENTS,
  };
  return [
    `CREATE OR REPLACE TEMP MACRO hm_money(minor, currency) AS CAST(CAST(minor AS DECIMAL(18,0)) * (CASE WHEN currency IN (${list(ZERO_DECIMAL)}) THEN 1 WHEN currency IN (${list(THREE_DECIMAL)}) THEN 0.001 ELSE 0.01 END) AS DECIMAL(18,3))`,
    `CREATE OR REPLACE TEMP MACRO hm_money_text(minor, currency) AS CAST(CAST(minor AS DECIMAL(30,12)) * (CASE WHEN currency IN (${list(ZERO_DECIMAL)}) THEN 1 WHEN currency IN (${list(THREE_DECIMAL)}) THEN 0.001 ELSE 0.01 END) AS DECIMAL(30,12))`,
    `CREATE OR REPLACE TEMP MACRO hm_minor_unit(currency) AS CASE WHEN currency IN (${list(ZERO_DECIMAL)}) THEN 1 WHEN currency IN (${list(THREE_DECIMAL)}) THEN 0.001 ELSE 0.01 END`,
    ...STRIPE_TABLES.flatMap((table) => [
      ...(table === "mrr_segments" ? FX : []),
      `CREATE OR REPLACE TEMP VIEW ${table} AS ${views[table]}`,
    ]),
  ];
}

const MONTHS = `(CASE p.billing_interval
    WHEN 'month' THEN p.billing_interval_count::DOUBLE
    WHEN 'year' THEN 12.0 * p.billing_interval_count
    WHEN 'week' THEN p.billing_interval_count * 12.0 / 52.0
    WHEN 'day' THEN p.billing_interval_count * 12.0 / 365.0
  END)`;

const FX = [
  `CREATE OR REPLACE TEMP VIEW hm_settlement AS
SELECT currency FROM balance_transactions GROUP BY currency ORDER BY count(*) DESC, currency LIMIT 1`,
  `CREATE OR REPLACE TEMP VIEW hm_fx AS
SELECT c.currency, b.created AS at, b.exchange_rate AS rate
FROM balance_transactions AS b JOIN charges AS c ON c.id = b.source
WHERE b.exchange_rate IS NOT NULL AND c.currency <> b.currency
  AND b.currency = (SELECT currency FROM hm_settlement)`,
  `CREATE OR REPLACE TEMP MACRO hm_rate(from_currency, rate) AS CASE
  WHEN from_currency = (SELECT currency FROM hm_settlement) THEN 1.0
  ELSE coalesce(rate, (SELECT arg_min(f.rate, f.at) FROM hm_fx AS f WHERE f.currency = from_currency))
END`,
];

const MRR_SEGMENTS = `WITH billed AS (
  SELECT l.id AS line, l.customer, l.subscription, l.subscription_item, l.price, l.product,
    l.proration, l.period_start, l.period_end, l.quantity, l.currency,
    l.amount - l.discount - l.inclusive_tax AS net, l.credited_lines
  FROM invoice_lines AS l
  WHERE l.subscription IS NOT NULL
    AND (l.invoice_status = 'paid' OR (l.invoice_status IN ('draft', 'open')
      AND l.subscription NOT IN (SELECT id FROM subscriptions WHERE status = 'unpaid')))
  UNION ALL
  SELECT ii.id, ii.customer, ii.subscription, ii.subscription_item, ii.price, ii.product,
    ii.proration, ii.period_start, ii.period_end, ii.quantity, ii.currency, ii.amount, NULL
  FROM invoice_items AS ii
  WHERE ii.invoice IS NULL AND ii.subscription IS NOT NULL
    AND ii.subscription NOT IN (SELECT id FROM subscriptions WHERE status = 'unpaid')
    AND ii.id NOT IN (SELECT invoice_item FROM invoice_lines WHERE invoice_item IS NOT NULL)
),
recurring AS (
  SELECT b.*, ${MONTHS} AS months, p.unit_amount, p.billing_interval, p.billing_interval_count
  FROM billed AS b JOIN prices AS p ON p.id = b.price
  WHERE p.type = 'recurring' AND coalesce(p.usage_type, 'licensed') = 'licensed'
    AND b.period_end > b.period_start
),
regular AS (
  SELECT *, net / months AS rate FROM recurring WHERE NOT proration
),
cycles AS (
  SELECT subscription, period_end, billing_interval, billing_interval_count,
    min(period_start) AS period_start
  FROM regular GROUP BY ALL
),
prorated AS (
  SELECT r.*,
    coalesce(c.period_start, CASE r.billing_interval
      WHEN 'month' THEN r.period_end - to_months(r.billing_interval_count)
      WHEN 'year' THEN r.period_end - to_years(r.billing_interval_count)
      WHEN 'week' THEN r.period_end - to_days(7 * r.billing_interval_count)
      WHEN 'day' THEN r.period_end - to_days(r.billing_interval_count)
    END) AS cycle_start
  FROM recurring AS r LEFT JOIN cycles AS c
    ON c.subscription = r.subscription AND c.period_end = r.period_end
    AND c.billing_interval = r.billing_interval AND c.billing_interval_count = r.billing_interval_count
  WHERE r.proration
),
estimated AS (
  SELECT p.*,
    p.net * epoch(p.period_end - p.cycle_start) / epoch(p.period_end - p.period_start) / p.months AS estimate,
    hm_minor_unit(p.currency) * epoch(p.period_end - p.cycle_start) / epoch(p.period_end - p.period_start) / p.months AS tolerance,
    sign(p.net) * p.unit_amount * p.quantity / p.months AS listed
  FROM prorated AS p
),
peers AS (
  SELECT e.line,
    arg_min(sign(e.net) * r.rate * e.quantity / r.quantity,
      CASE WHEN r.quantity = e.quantity THEN 0 ELSE 1e12 END + abs(epoch(r.period_start - e.period_start))) AS peer
  FROM estimated AS e JOIN regular AS r
    ON r.subscription_item = e.subscription_item AND r.price = e.price AND r.quantity > 0
  GROUP BY e.line
),
first_pass AS (
  SELECT line, rate FROM regular
  UNION ALL
  SELECT e.line, CASE
    WHEN p.peer IS NOT NULL AND abs(p.peer - e.estimate) <= e.tolerance THEN p.peer
    WHEN e.listed IS NOT NULL AND abs(e.listed - e.estimate) <= e.tolerance THEN e.listed
    ELSE e.estimate
  END
  FROM estimated AS e LEFT JOIN peers AS p ON p.line = e.line
),
credits AS (
  SELECT e.line, -sum(coalesce(f.rate, 0)) AS credited, count(l.id) AS found,
    len(e.credited_lines) AS wanted
  FROM estimated AS e
  JOIN invoice_lines AS l ON list_contains(e.credited_lines, l.id)
  LEFT JOIN first_pass AS f ON f.line = l.id
  WHERE e.net < 0 AND len(e.credited_lines) > 0
  GROUP BY e.line, len(e.credited_lines)
),
implied AS (
  SELECT e.line, -arg_max(coalesce(f.rate, 0), x.period_start) AS credited
  FROM estimated AS e
  JOIN (
    SELECT id, subscription_item, price, quantity, period_start, period_end, amount FROM invoice_lines
    UNION ALL
    SELECT id, subscription_item, price, quantity, period_start, period_end, amount
    FROM invoice_items WHERE invoice IS NULL
  ) AS x
    ON x.subscription_item = e.subscription_item AND x.price = e.price AND x.quantity = e.quantity
    AND x.period_end = e.period_end AND x.period_start < e.period_start AND x.amount > 0
  LEFT JOIN first_pass AS f ON f.line = x.id
  WHERE e.net < 0 AND coalesce(len(e.credited_lines), 0) = 0
  GROUP BY e.line
),
rated AS (
  SELECT line, customer, subscription, subscription_item, price, product, proration, period_start,
    period_end, quantity, currency, rate
  FROM regular
  UNION ALL
  SELECT e.line, e.customer, e.subscription, e.subscription_item, e.price, e.product, e.proration,
    e.period_start, e.period_end, e.quantity, e.currency,
    CASE WHEN c.found = c.wanted THEN c.credited ELSE coalesce(i.credited, f.rate) END
  FROM estimated AS e JOIN first_pass AS f ON f.line = e.line
  LEFT JOIN credits AS c ON c.line = e.line
  LEFT JOIN implied AS i ON i.line = e.line
),
latest AS (
  SELECT subscription_item, max(period_end) AS period_end
  FROM (
    SELECT subscription_item, period_end FROM invoice_lines WHERE subscription_item IS NOT NULL
    UNION ALL
    SELECT subscription_item, period_end FROM invoice_items
    WHERE invoice IS NULL AND subscription_item IS NOT NULL
  )
  GROUP BY subscription_item
),
running AS (
  SELECT r.line
  FROM rated AS r
  JOIN latest AS l ON l.subscription_item = r.subscription_item AND l.period_end = r.period_end
  JOIN subscriptions AS s ON s.id = r.subscription
  WHERE s.status IN ('active', 'past_due') AND s.ended_at IS NULL
    AND (s.cancel_at IS NULL OR s.cancel_at > r.period_end)
    AND r.subscription_item IN (SELECT id FROM subscription_items)
),
spans AS (
  SELECT r.*, CASE WHEN r.line IN (SELECT line FROM running) THEN NULL ELSE r.period_end END AS ends_at
  FROM rated AS r
)
SELECT sp.subscription, sp.subscription_item, sp.customer, sp.price, sp.product, sp.currency,
  sp.period_start AS starts_at,
  CASE
    WHEN s.ended_at IS NOT NULL THEN least(coalesce(sp.ends_at, s.ended_at), s.ended_at)
    WHEN s.cancel_at IS NOT NULL THEN least(coalesce(sp.ends_at, s.cancel_at), s.cancel_at)
    ELSE sp.ends_at
  END AS ends_at,
  CAST(round(sp.rate, 6) AS DECIMAL(24,6)) AS mrr, sp.proration, sp.line
FROM spans AS sp LEFT JOIN subscriptions AS s ON s.id = sp.subscription
WHERE (s.ended_at IS NULL OR sp.period_start < s.ended_at)
  AND (s.ended_at IS NOT NULL OR s.cancel_at IS NULL OR sp.period_start < s.cancel_at)`;

const MRR_MOVEMENTS = `WITH steps AS (
  SELECT customer, currency, starts_at AS moved_at, mrr AS delta FROM mrr_segments
  UNION ALL
  SELECT customer, currency, ends_at, -mrr FROM mrr_segments WHERE ends_at IS NOT NULL
),
merged AS (
  SELECT customer, currency, moved_at, sum(delta) AS delta FROM steps GROUP BY customer, currency, moved_at
),
levels AS (
  SELECT customer, currency, moved_at, delta,
    sum(delta) OVER (PARTITION BY customer, currency ORDER BY moved_at ROWS UNBOUNDED PRECEDING) AS mrr_after
  FROM merged
),
marked AS (
  SELECT *, mrr_after - delta AS mrr_before,
    coalesce(bool_or(mrr_after > 0) OVER (PARTITION BY customer, currency ORDER BY moved_at
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), false) AS paid_before
  FROM levels
  WHERE delta <> 0
)
SELECT m.customer, m.currency, m.moved_at,
  CASE
    WHEN mrr_before <= 0 AND mrr_after > 0 THEN CASE WHEN paid_before THEN 'reactivation' ELSE 'new' END
    WHEN mrr_before > 0 AND mrr_after <= 0 THEN 'churn'
    WHEN delta > 0 THEN 'expansion'
    ELSE 'contraction'
  END AS kind,
  CAST(delta AS DECIMAL(24,6)) AS amount, CAST(mrr_before AS DECIMAL(24,6)) AS mrr_before,
  CAST(mrr_after AS DECIMAL(24,6)) AS mrr_after,
  (SELECT currency FROM hm_settlement) AS converted_currency,
  CAST(round(delta * hm_rate(m.currency, f.rate), 6) AS DECIMAL(24,6)) AS amount_converted
FROM marked AS m ASOF LEFT JOIN hm_fx AS f ON f.currency = m.currency AND f.at <= m.moved_at`;
