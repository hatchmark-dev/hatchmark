# Juniper & Co. · Online store

A one-page dashboard for a home goods store that sells online. It answers:

- How did revenue, orders, conversion and average order value move against the same days last year?
- Which channels drove the Black Friday week?
- Where do shoppers drop out between landing and ordering?
- Which products bring in the most revenue?
- Which states order the most for their population?

## Build it

```sh
npx hatchmark build
npx hatchmark dev
```

The dashboard is fixed at November 29, 2026 (`period.asOf`), so every build gives the same page.

## Data

The data is synthetic, made by a seeded generator: daily sessions, orders and revenue by channel from September 2025, and for the last 90 days the checkout funnel by step, orders by state and channel, and units and revenue for 81 products in eight categories. Revenue is in USD, net of discounts and before returns. Every file in `data/` agrees with the others: the funnel's ordered step, the state orders and the product revenue add up to the daily totals.

Regenerate it with:

```sh
node examples/juniper-co/generate.ts
```
