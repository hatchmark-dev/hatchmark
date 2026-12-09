# Larkspur: recurring revenue from Stripe

A one-page revenue summary for a SaaS company that bills through Stripe: three plans (Starter,
Growth and Scale) with monthly, quarterly and yearly prices, extra seats, usage-based API calls, and
customers paying in US dollars, euros, pounds and yen. The page answers:

- Where MRR stands, by product, and how it moved: new customers, upgrades, returning customers,
  downgrades and churn.
- How fast MRR leaks to contraction and churn each month.
- How much money actually came in, after refunds, month by month.
- Which countries carry the revenue and the churn.

The header filters by period and country, and every block follows them.

## Build it

```sh
npx hatchmark build
npx hatchmark dev
```

The period is fixed to data through November 29, 2026, so every build gives the same page.

## Connect your own Stripe account

The files in `data/` are the tables a `stripe` source syncs, taken from a simulated Stripe
account with trials, coupons, mid-period upgrades with prorations, cancellations, inclusive VAT and
four currencies. To chart your own account:

1. Create a restricted key with Read access to Customers, Products, Prices, Subscriptions, Invoices,
   Charges, Balance transaction sources and Events, and set it as `STRIPE_API_KEY`.
2. Replace the `sources` in `hatchmark.yaml` with the ones in `stripe.yaml`.
3. Remove the fixed `asOf` and `range` from `dashboards/revenue.yaml` so the page follows your data.

The first build copies the account into `.hatchmark/stripe/`; later builds fetch only what changed.
`hatchmark docs stripe` defines MRR and each movement.

## Metrics

| Metric                 | What it counts                                                                  |
| ---------------------- | ------------------------------------------------------------------------------- |
| `mrr`                  | MRR at the end of the day, every currency converted to US dollars               |
| `paying_customers`     | Customers with MRR above zero                                                   |
| `net_new_mrr`          | The sum of every MRR movement in the period                                     |
| `new_mrr` and the rest | One kind of movement each: new, expansion, reactivation, contraction and churn  |
| `gross_mrr_churn_rate` | Contraction and churn per month, over the MRR at risk that month                |
| `churned_customers`    | Customers whose MRR fell to zero                                                |
| `net_revenue`          | Payments minus refunds and disputes, before Stripe fees, as Stripe settled them |
| `refunds`              | Money returned to customers                                                     |
