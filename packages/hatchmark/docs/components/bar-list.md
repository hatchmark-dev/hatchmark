# Bar list

A bar list ranks categories by one metric: revenue by industry, orders by country, the slowest
regions to ship. Each row has its rank, its name, a bar and the value, so long names stay readable
and the order is the point.

```yaml
type: bar_list
title: Software leads revenue again
metric: revenue
by: industry
span: 6
```

| Field    | Meaning                                                                              |
| -------- | ------------------------------------------------------------------------------------ |
| `type`   | `"bar_list"`.                                                                        |
| `metric` | One metric. Any metric works: sums, counts, distinct counts, averages and ratios.    |
| `by`     | The column whose values become rows.                                                 |
| `limit`  | Rows to show, 1 to 50, default 10. The card says how many more categories there are. |
| `order`  | `desc` (default) lists the highest value first, `asc` the lowest.                    |

Blocks also take the usual `id`, `title` and `span`. A bar list is as tall as its rows, so it
takes no `height`. Pick a pie or donut instead when a few categories are parts of one whole, and a
bar chart when you compare several metrics or split by a second column.

## What the numbers are

- **Each row is the metric over that category's rows**, recomputed in SQL, so distinct counts,
  averages and ratios are right per row and never summed.
- **Order**: by value, highest first (or lowest with `order: asc`). Ties share a rank (1, 2, 2, 4)
  and are listed by name. Categories whose value is undefined, such as a ratio with no
  denominator, come last with no rank.
- **A null value in `by` is a real category**, shown as "(empty)".
- **Limit** keeps the first `limit` rows in that order; the subtitle says "top 10 of 24" (or
  "bottom" with `asc`) and the card says how many more categories there are.
- Filters and the period recompute every row with the rest of the dashboard.

## What it draws

- One row per category: the rank, the name, a bar in the theme's first series colour and the value
  in the metric's compact format. A long name wraps onto more lines, so it is always readable
  in full. A zero value draws no bar.
- Bars are drawn to the largest absolute value shown, so the row with the largest size fills the
  track. A negative value draws a lighter bar from the same edge, at its size, and the value keeps
  its sign.
- A bar list is at least 3 of the 12 columns wide, like a chart: a smaller `span` is drawn 3
  wide, with warning HM2024.
- The list grows with its rows instead of scrolling. Hovering a row highlights it.
- Screen readers get an ordered list labelled with the metric.
- With no data the card says why: "No <metric> in this period", or "No complete day yet".

This is the same ranked list a map draws beside its regions ([map.md](map.md)).
