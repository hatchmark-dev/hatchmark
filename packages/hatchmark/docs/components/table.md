# Table

Metrics by one to three columns, with a total row. Readers sort by any column and download the
rows as CSV.

```yaml
type: table
title: The top 8 countries bring in 79% of revenue
by: [country]
metrics: [revenue, orders, avg_order_value]
percentOfTotal: [revenue]
bars: [orders]
sort:
  by: revenue
  order: desc
limit: 8
other: true
```

## Options

| Field                 | Type                         | Default              | Description                                                        |
| --------------------- | ---------------------------- | -------------------- | ------------------------------------------------------------------ |
| `by`                  | 1–3 columns                  | required             | Grouping columns, outermost first.                                 |
| `metrics`             | 1–12 metric names            | required             | One column each.                                                   |
| `percentOfTotal`      | metric names                 | none                 | Add a "% of total" column with a share bar. Additive metrics only. |
| `totals`              | boolean                      | `true`               | The total row, recomputed from all rows.                           |
| `sort`                | `{ by, order }`              | first metric, `desc` | A metric or a `by` column.                                         |
| `limit`               | 1–1,000                      | all                  | Rows shown. With `subtotals`, rows in each innermost group.        |
| `other`               | boolean                      | `false`              | With `limit`: fold the rest into one "Other" row.                  |
| `subtotals`           | boolean                      | `false`              | A subtotal row per group of each outer `by` column.                |
| `bars`                | metric names                 | none                 | Draw a bar behind each value. Must also be in `metrics`.           |
| `overflow`            | `page`, `scroll`             | from the layout      | How a table past 15 rows fits. See [Long tables](#long-tables).    |
| `height`              | `compact`, `default`, `tall` | none                 | Rows shown before the table scrolls inside its card.               |
| `span`, `title`, `id` |                              |                      | As for [every block](../reference/dashboards.md#blocks).           |

## Examples

### Top N and Other

`limit` keeps the first rows in `sort` order. With `other: true` the rest become one "Other (16)"
row, recomputed from its rows: Other's average order value is Other's revenue ÷ Other's orders.
Distinct counts and medians can't be folded, so Other shows `—` for them (HM4063).

```yaml
type: table
by: [state]
metrics: [revenue, customers]
limit: 10
other: true
```

### Subtotals

With two or three `by` columns, `subtotals: true` adds a row per group, computed from the query
(SQL `ROLLUP`), so a distinct count or an average is right at every level. `limit` and `other` then
apply inside each group: the top 3 states of every region, the rest of each region as Other.

```yaml
type: table
by: [region, state]
metrics: [revenue, orders]
subtotals: true
limit: 3
other: true
```

## Long tables

A table past 15 rows keeps its header and total in view:

- **`page`**, the default for a table alone in its grid row: the card grows with its rows and the
  page scrolls, with the header pinned to the top of the window (below the page's bar on a phone) and
  the total to the bottom.
- **`scroll`**, the default for a table that shares its row: the card keeps about 16 rows and scrolls
  inside, so the cards in the row stay level.

`height` makes a table scroll inside its card, showing about 7, 15 or 25 rows for `compact`,
`default` and `tall`. Tables don't paginate; use `limit` with `other`, or subtotals. Printing shows
every row.

## Behavior

- Numbers are right-aligned in each metric's format. Undefined values show `—`; a null group shows
  "(empty)".
- The total covers every row in the window, including rows `limit` removed, and says so: "Showing 15
  of 21 rows. The total covers all 21."
- Every column header sorts: metrics descending first, groups ascending. Sorting never changes which
  rows `limit` kept.
- "Download CSV" saves the table as shown, with full-precision numbers, comma-separated, whatever the
  project's [locale](../reference/project.md#locale).
- A column whose metric's data ends earlier than the rest gets a marker in its header.
- On phones the table scrolls sideways with its key column pinned, and bars are hidden.

## Checks

| Code   | When                                                        |
| ------ | ----------------------------------------------------------- |
| HM4001 | `percentOfTotal` on a metric that doesn't add up.           |
| HM2006 | A metric in `bars` isn't in `metrics`.                      |
| HM4063 | Other can't be folded for a metric, so it shows `—`.        |
| HM2026 | `overflow: page` in a shared row stretches the other cards. |
| HM2031 | `height` with `overflow: page` has no effect.               |
| HM3002 | The spec asks for pagination.                               |

`hatchmark explain <code>` explains a check and how to fix it.
