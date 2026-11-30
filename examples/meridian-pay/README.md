# Meridian Pay · Global payments

A one-page dashboard for a card payments processor. It answers:

- How much volume did we process in the last 30 days, and how did authorization and chargeback rates move against the 30 days before?
- Which card-issuing countries bring the volume?
- How did Black Friday compare with an ordinary day?
- Why are payments declined?
- Do larger markets authorize more payments?
- How does each region authorize, with region rates recomputed from their own rows?

## Build it

```sh
npx hatchmark build
npx hatchmark dev
```

The dashboard is fixed at November 30, 2026 (`period.asOf`), with data through 6:00 AM New York time that day, so every build gives the same page. Today's partial day shows as in progress.

## Data

The data is synthetic, made by a seeded generator: daily card payments from October 1, 2026, by card-issuing country (43 countries in five regions), network and channel, with attempts, approvals, approved volume in USD and chargebacks; declines by reason; and the daily volume of the 30 days before the period, placed 30 days later for the comparison line. Declines by reason add up to attempts minus approvals.

Regenerate it with:

```sh
node examples/meridian-pay/generate.ts
```
