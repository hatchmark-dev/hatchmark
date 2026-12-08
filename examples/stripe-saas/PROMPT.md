# Request

I need a one-page recurring revenue dashboard for Larkspur, built on our Stripe account. The founders open it every Monday and want to know whether MRR is growing and what is eating into it.

The page should answer:

- Where MRR stands at the end of each month, split by product, with net new MRR, monthly gross MRR churn and net revenue next to it.
- How MRR got from the start of the period to the end: new customers, upgrades, customers who came back, downgrades and churn as a bridge.
- How much money came in each month after refunds.
- Which countries carry MRR, customers, churn and refunds.
- A short note with the main numbers that moved.

Let readers switch between the last month, the last three months, the last 12 months and year to date, and filter by country. Compare with the previous period. Write card titles as findings, not labels.

The data comes from Stripe through Hatchmark's stripe source: daily MRR by customer, currency, product and country (`mrr_daily`), every MRR movement by customer with its kind (`mrr_movements`; losses are negative amounts) and the balance transactions (`balance_transactions`). Customers pay in USD, EUR, GBP and JPY; report everything in US dollars using the converted columns.
