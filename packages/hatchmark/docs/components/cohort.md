# Cohort

A cohort grid follows who you won and how many stay: customers grouped by the month they first
show up, with the share of each group still active in every month after. Read along a row for one
cohort's life, and down a column to see whether newer cohorts keep better than older ones.

```yaml
type: cohort
title: Four in ten accounts are still active a year in
metric: active_accounts
```

| Field    | Meaning                                                                                                                                                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`   | `"cohort"`.                                                                                                                                                                                               |
| `metric` | An aggregate metric with a time column: `count_distinct` of the entity for retention (active customers), or `sum` or `count` for revenue or usage kept against the first period. Anything else is HM2070. |
| `entity` | The column that identifies who is followed, such as `customer_id`. Defaults to the column a `count_distinct` metric counts; a `sum` or `count` metric needs it (HM2071).                                  |
| `grain`  | Optional. The period of each cohort and of each column after it: `day`, `week`, `month` (default), `quarter` or `year`.                                                                                   |

Blocks also take the usual `id`, `title` and `span`. A cohort grid is as tall as its cohorts, so it
takes no `height`.

```yaml
type: cohort
title: Revenue kept by signup quarter
metric: mrr
entity: account_id
grain: quarter
```

## What the numbers are

- **Each entity joins one cohort**: the period of its first row over all the data the metric
  counts, after select and segment filters and the metric's own `where`. A customer who first
  ordered in 2024 is never in a 2026 cohort, however the dashboard period is set. Rows with no
  entity are left out.
- **Cohorts shown** are those that start inside the dashboard period, oldest first. A period
  filter does not move the grid: it always covers the dashboard's own period.
- **Each cell is the metric over that cohort's rows in that period**, computed in SQL, so a
  distinct count counts each customer once per period.
- **Period 0 is the cohort's first period** and the base of its row. With a `count_distinct`
  metric a cell's share is the part of the cohort active in that period. With a `sum` or `count` it
  is that period's value over the first period's, so expansion can push it past 100%.
- **A period with no rows is 0%**, not a gap: the cohort is still there, but nobody in it was active.
- **Partial periods**: a period the data does not fully cover yet, such as the current month, is
  marked as partial. Its value is real but not final.
- **Average** is weighted: per column, the sum of the cells over the sum of the first periods of
  the same cohorts. Cohorts whose cell is partial or not reached yet are left out of that column,
  so a half-finished month never drags the average down. A column with no complete cell has no
  average.
- **At most 36 cohorts** are drawn. When the period holds more, such as a year of weeks, the latest
  36 are kept with warning HM5070; the numbers of the cohorts shown do not change.

## What it draws

- One row per cohort: its name (such as "Mar 2026" or "Q1 2026"), its size in period 0 and one cell
  per period, with the share rounded to a whole percent.
- Cells are shaded on a seven-step sequential ramp from the lowest to the highest share after
  period 0, so the drop-off between later periods stays visible. The ramp has its own light and
  dark values.
- Partial cells are hatched and set in italics, and the note under the grid says what hatching
  means.
- A last row gives the average per column.
- Hovering or focusing a cell shows the cohort, the period, the share to one decimal, the count
  behind it ("142 of 414 active accounts") and, for a partial cell, the date the data runs through.
- On narrow cards (under 520 px, so on phones) the size moves under the cohort name, column heads
  shorten to the period number, and the grid scrolls sideways with the cohort column pinned.
- Screen readers get a table with a caption, row and column headers, and partial cells announced.
- A cohort grid is at least 3 of the 12 columns wide: a smaller `span` is drawn 3 wide, with
  warning HM2024.
- With no data the card says why: "No <metric> in this period", or "No complete day yet".
