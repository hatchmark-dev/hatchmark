# Request

I need a one-page revenue and retention dashboard for the Northwind Cloud leadership team. They open it before the monthly business review and should be able to tell at a glance whether we are on track for the $50M year-end ARR target.

The page should answer:

- Where ARR stands against the year-end target, split by plan (Starter, Growth, Enterprise), with net revenue retention, monthly gross churn and new ARR next to it.
- How ARR got from a year ago to today: new logos, expansion, contraction and churn as a bridge.
- Whether each signup quarter keeps and grows the ARR it signed.
- Which accounts are the largest, with their plan, region, seats and how much they changed over the year.
- A short note with the main numbers that moved.

Let readers switch between the last 12 months and year to date, and filter by plan and region. Compare with the same period a year earlier. Write card titles as findings, not labels.

The data is in CSV files under `data/`: a daily ARR snapshot by plan and region (`arr_daily`), every ARR movement by account with its kind (`arr_movements`: new, expansion, contraction, churn; losses are negative amounts), account snapshots with ARR, seats and ARR a year earlier (`account_snapshots`), quarter-end ARR by account (`account_quarters`) and the year-end target by plan and region (`arr_targets`). Amounts are in USD; the team works in Pacific time.
