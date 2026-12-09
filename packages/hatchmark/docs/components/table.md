# Table

Metrics by one to three columns, with a total row. Readers sort by any column, search the rows, page
through them and download them as CSV.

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
| `limit`               | 1–1,000                      | all                  | Rows kept. With `subtotals`, rows in each innermost group.         |
| `other`               | boolean                      | `false`              | With `limit`: fold the rest into one "Other" row.                  |
| `subtotals`           | boolean                      | `false`              | A subtotal row per group of each outer `by` column.                |
| `bars`                | metric names                 | none                 | Draw a bar behind each value. Must also be in `metrics`.           |
| `rowsPerPage`         | 5–100                        | none                 | Rows on each page. See [Pages](#pages).                            |
| `search`              | boolean                      | `false`              | A search box over the group values. See [Search](#search).         |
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
`default` and `tall`. Printing shows every row.

To keep a long table short, show the top rows with `limit` and `other`, split the rows into pages,
or let readers search them.

### Pages

```yaml
type: table
by: [state]
metrics: [revenue, orders]
rowsPerPage: 25
search: true
```

`rowsPerPage` shows that many rows at a time, with the range and Previous and Next buttons under
the table: "26–50 of 412 rows". Pages split the rows the table keeps, after `limit`, so a table
with `limit: 100` and `rowsPerPage: 25` has four pages.

- Sorting a column sorts every row, not one page, and goes back to the first page.
- With `subtotals`, subtotal rows don't count toward a page. A group that continues onto the next
  page repeats its subtotal row at the top, so every row shows under its group.
- An Other row stays last, on the last page (with `subtotals`, last in its group).
- The total row covers every row on every page.
- "Download CSV" saves every row of every page.
- Printing, and a page opened without JavaScript, show every row.

### Search

`search: true` adds a search box beside "Download CSV". It keeps the rows whose group values, the
`by` columns, contain the text, ignoring case and accents, so "sao" finds "São Paulo".

- With `subtotals`, a group's name keeps all its rows: "west" shows every state of the West.
- Other rows only show when their group matches; the rows Other folds are not searchable.
- The total row still covers every row, and the table says so: "12 of 412 rows match. The total
  covers all 412."
- Pages page through the matches.
- "Download CSV" saves the matching rows only, without subtotal, Other or total rows, which cover
  rows outside the search.
- The search is kept in the page's address as `search.<block id>`, so a link opens with it, and it
  stays when the reader changes a filter.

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
| HM2075 | `rowsPerPage` on a table whose `limit` fits on one page.    |
| HM3002 | An unknown option, such as `pageSize`: use `rowsPerPage`.   |

`hatchmark explain <code>` explains a check and how to fix it.
