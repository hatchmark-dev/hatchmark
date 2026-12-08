# Use Stripe data

A `stripe` source copies your Stripe account into a local DuckDB file and reads one of its tables:
customers, subscriptions, invoices, charges, refunds, balance transactions, and the MRR tables
Hatchmark derives from them. Metrics on those tables work like metrics on any other source, so MRR,
churn and net revenue are defined once in YAML and every dashboard reads the same numbers.

## 1. Create a restricted key

In the Stripe dashboard, open **Developers → API keys** and create a restricted key with **Read**
access to Customers, Products, Prices, Subscriptions, Invoices, Charges, Balance transaction sources
and Events, and no write access. Hatchmark only reads.

```sh
export STRIPE_API_KEY="rk_live_..."
```

The key goes in an environment variable, never in `hatchmark.yaml`. Hatchmark sends a live key only to
`api.stripe.com`, and never writes it to a file, a message or telemetry. A test-mode key
(`rk_test_...`) reads your test data, which is a good first run; it may also go to another
`https` host you set, or to a mock server on this machine over `http`.

## 2. Add the sources

Each source names one synced table. Sources that share a key share one copy of the account.

```yaml
sources:
  mrr_daily:
    type: stripe
    env: STRIPE_API_KEY
    table: mrr_daily
    freshness: { through: as_of }
    max_age: { hours: 6 }
  mrr_movements:
    type: stripe
    env: STRIPE_API_KEY
    table: mrr_movements
    max_age: { hours: 6 }
  balance_transactions:
    type: stripe
    env: STRIPE_API_KEY
    table: balance_transactions
    max_age: { hours: 6 }
```

`query` in place of `table` runs one DuckDB `SELECT` over the synced tables, such as a join that
adds the customer's country to each movement:

```yaml
movements_by_country:
  type: stripe
  env: STRIPE_API_KEY
  query: >
    SELECT m.*, c.country
    FROM mrr_movements AS m LEFT JOIN customers AS c ON c.id = m.customer
```

[Stripe](../reference/sources.md#stripe) in the sources reference lists every table and column.

## 3. Define the metrics

```yaml
# metrics/mrr.yaml
label: MRR
description: Monthly recurring revenue at the end of the day, in US dollars.
type: aggregate
table: mrr_daily
aggregate: sum
column: mrr
filters:
  - { column: currency, op: eq, value: usd }
time: day
over_time: last
format: { type: currency }
better: up
```

```yaml
# metrics/churned_mrr.yaml
label: Churned MRR
description: MRR of customers whose last subscription ended, as a positive amount.
type: sql
table: mrr_movements
sql: -sum(amount)
additive: true
filters:
  - { column: kind, op: eq, value: churn }
  - { column: currency, op: eq, value: usd }
time: moved_at
format: { type: currency }
better: down
```

```yaml
# metrics/net_revenue.yaml
label: Net revenue
description: Payments minus refunds and disputes, before Stripe fees, in the account's settlement currency.
type: aggregate
table: balance_transactions
aggregate: sum
column: amount
filters:
  - {
      column: reporting_category,
      op: in,
      values: [charge, refund, dispute, dispute_reversal, partial_capture_reversal],
    }
time: created
format: { type: currency }
better: up
```

A monthly MRR churn rate divides churned MRR by the MRR the month started with; the
[SaaS example](https://github.com/hatchmark-dev/hatchmark/tree/main/examples/stripe-saas) has it,
with new, expansion, contraction and reactivation MRR and the customer counts.

## How MRR is defined

MRR is what each subscription is billed for, spread evenly over its billing period and expressed per
month. Hatchmark reads it from invoice lines, so it follows what Stripe actually billed:

- **Normalised to a month.** A line's amount is divided by the months its price's interval covers:
  a yearly price by 12, a quarterly one by 3. Weeks count 52 to the year and days 365, so a weekly
  price of $10 is $43.33 a month.
- **Discounts are taken off.** Each line counts after its discounts, as the invoice applied them. A
  coupon that applies once lowers MRR for its first billing period only; a repeating coupon until it
  ends; a forever coupon always.
- **Tax is not revenue.** Tax added on top of a price never counts. Tax included in a price
  (`tax_behavior: inclusive`) is taken off the line.
- **Trials count 0.** A trialing subscription bills $0, so it adds no MRR until its first paid
  period. The day it converts is a `new` movement.
- **Plan and quantity changes count from the moment they happen.** When a subscription changes
  mid-period with prorations, the credit for the old plan and the charge for the new one are each
  scaled back up to a full period, so MRR moves to the new plan's rate at the instant of the change,
  not by the prorated amount. A credit takes off the MRR of the line it refunds: the line it names,
  or else the latest earlier line for the same item, price and quantity in that period. A charge
  takes the full-period rate of a regular invoice for the same item and price when the scaled amount
  is within Stripe's rounding of it; otherwise the scaled amount stands, and since Stripe rounds
  prorations to the cent it can be off by a few cents until the next full period. A change made
  without prorations shows from the next billing period, when it is billed.
- **Pending prorations count.** Prorations Stripe holds for the next invoice count from the change,
  as the invoice items they are, net of discounts once they are invoiced. If that invoice is voided
  or marked uncollectible, they count 0 like the rest of it.
- **Multi-item subscriptions** add up their items. Each item keeps its own product, so MRR splits by
  product.
- **Usage-based (metered) prices are not MRR.** They are billed after the fact, so they count in net
  revenue but never in MRR. One-time prices and invoice items count only in net revenue.
- **Void and uncollectible invoices count 0** for the period they bill. Draft, open and paid ones
  count, so a subscription that is past due still has MRR. Once Stripe marks a subscription
  `unpaid`, its invoices that are still open count 0, so its MRR stops where its last paid period
  ends.
- **MRR ends when the subscription ends.** A subscription that is canceled at once stops at that
  instant; one set to cancel later stops at its `cancel_at`, whether that is the period end or a
  date of your choosing. A running subscription keeps its last
  rate after its last invoice, until something changes it.
- **Each currency stays separate.** Amounts are in major units (dollars, euros, yen) and every row
  carries its `currency`; Hatchmark never adds two currencies in `mrr`. For one total,
  `mrr_daily` and `mrr_movements` also carry `mrr_converted` and `amount_converted` in
  `converted_currency`, the currency most of the account's balance transactions are in. Each
  amount is converted at the rate Stripe used for the latest payment in that currency up to that
  day (before the first such payment, at the first rate), so it follows the rates the account
  actually got. A currency no payment was ever converted from has no rate, and its converted
  amount is empty. Net revenue from `balance_transactions` is already in the settlement currency.

`mrr_segments` holds the pieces: one row per invoice line with the MRR it adds from `starts_at`
until `ends_at` (empty while it runs). `mrr_daily` adds them up per customer, currency and
product at the end of each day in UTC, through the day of the sync. For days in another time zone,
read `mrr_segments` in `query` with your own day boundaries.

## How movements are classified

`mrr_movements` compares each customer's MRR, per currency, just before and just after every
change:

| `kind`         | Before | After                       |
| -------------- | ------ | --------------------------- |
| `new`          | 0      | more than 0, the first time |
| `reactivation` | 0      | more than 0, after a churn  |
| `expansion`    | > 0    | higher                      |
| `contraction`  | > 0    | lower, but above 0          |
| `churn`        | > 0    | 0                           |

`amount` is the change, negative for contraction and churn, so the movements up to any instant
add up to the MRR at that instant. A customer who cancels one subscription but keeps another
contracts rather than churns.

## How the sync works

The first command that needs the rows lists every object, 100 at a time, and keeps them in
`.hatchmark/stripe/`. Later commands read Stripe's events since the last sync and fetch only the
objects that changed, so they take seconds. Stripe keeps events for 30 days: a copy older than that
is listed again in full, which also drops objects deleted meanwhile. Delete `.hatchmark/stripe/`
to start over.

- **Resumable.** The copy is saved after every page. A sync that stops, for a network failure or a
  rate limit, goes on from where it stopped on the next run.
- **Rate limits.** Requests are paced under Stripe's limits. When Stripe answers 429, Hatchmark waits
  as long as it asks, up to 5 minutes, and tries again. It stops with `HM2059` when the limit
  persists or Stripe asks for a longer wait.
- **`max_age`** reuses a source's rows, read from the copy, without contacting Stripe while they
  are younger than that, so `dev` and repeated builds start at once. The reuse is per source: one
  whose `table` or `query` changed does not reuse the earlier rows.
- **Archived and inline prices.** Prices are listed whether active or archived, and a price an
  invoice or subscription names that no listing returns, such as an inline price, is fetched by its
  ID.
- **`check`** never contacts Stripe: it reads the columns, which are always the same, from the
  local copy or from an empty one.
- The sync reads with a fixed Stripe API version, so tables keep their columns when your account's
  default version changes.

A key Stripe refuses, or one missing a permission, stops the build with `HM2041`, naming the
permission to add.
