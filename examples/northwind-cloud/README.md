# Northwind Cloud: revenue and retention

An executive summary for a SaaS company that sells three plans (Starter, Growth and Enterprise) in three regions. One page answers:

- Is ARR on track for the year-end target, and which plans carry it?
- What moved ARR over the last 12 months: new logos, expansion, contraction and churn?
- Do accounts keep and grow what they signed, cohort by cohort?
- Which accounts are the largest, and how did they change?

The header filters by period, plan and region, and every block follows them.

## Build it

```sh
npx hatchmark build
npx hatchmark dev
```

The period is fixed to data through November 28, 2026, so every build gives the same page.

## Data

The data is synthetic: about 1,400 accounts from a seeded simulation of sign-ups, expansions, contractions and cancellations. Every file is derived from the same simulated accounts, so the ARR bridge, the KPIs, the chart and the cohort grid agree.

| File                         | Rows                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `data/arr_daily.csv`         | ARR at the end of every day, by plan and region                                            |
| `data/arr_movements.csv`     | Each new, expansion, contraction and churn movement, by account                            |
| `data/account_snapshots.csv` | Each account's ARR and seats on Nov 28, 2025 and Nov 28, 2026, with its ARR a year earlier |
| `data/account_quarters.csv`  | Each account's ARR at the end of every quarter, for the cohort grid                        |
| `data/arr_targets.csv`       | The year-end ARR target by plan and region                                                 |

Regenerate it with:

```sh
node examples/northwind-cloud/generate.ts
```
