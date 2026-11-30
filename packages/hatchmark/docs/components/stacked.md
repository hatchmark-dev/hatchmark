# Stacked and 100% stacked

Bar and area charts that stack their series, so the stack shows a total and each segment its part
of it. `stack: true` stacks the values; `stack: percent` stacks them to 100%, so every bar or
bucket shows each part's share of its total.

```yaml
type: bar
title: Marketplaces matter more outside North America
metrics: [revenue]
by: region
split: channel
stack: percent
```

| Field     | Meaning                                                                                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `stack`   | On `bar` and `area` blocks: `true` stacks the series, `"percent"` stacks them to 100%, `false` (the default) does not stack. |
| `split`   | The usual way to get parts: one metric split by a column, such as `channel`.                                                 |
| `metrics` | Several metrics stack too, when they are parts of one whole in the same unit (gross revenue and refunds, say).               |

Every other field is the [bar](bar.md) or [area](line.md) block's: `by` or `grain`, `grains`,
`orientation`, `sort` and `limit`.

## One bar of shares

A `bar` with `split` and neither `by` nor `grain` is one bar for the whole period, stacked to
100%, with a key below it that lists each part's value and share and the total.

```yaml
type: bar
title: Why payments were declined
metrics: [declines]
split: decline_reason
```

- It always stacks to 100%: `stack` may be left out or set to `percent`. `orientation`, `sort`,
  `limit` and `target` shape an axis, which this bar does not have, so they are errors (HM3007).
- Parts are ordered largest first. Like a pie, the bar shows the five largest, and the rest
  are folded into one "Other (n more)" part in the context colour, so a column with hundreds of
  values still draws a short card.
- The total is the metric over every row in the period, recomputed from rows like any other
  stack's total, and each share is the part divided by it. Other is the metric over the rows of
  the parts it holds, computed the same way as a pie's Other.
- It needs a metric whose parts add up to the total, like any 100% stack: a distinct count, an
  average or a ratio is error HM4001, and the dashboard does not build until it is fixed. A part
  below zero gets warning HM4061, also when it is folded into Other.
- When the period or a filter leaves no rows, the bar says so and the block keeps the total its
  SQL gives over no rows.
- Filters recompute the parts, the total and the shares together.
- Hover or tap the bar for a tooltip with every part; screen readers get a table of the parts with
  their values and shares.

## What the numbers are

- **The total is recomputed from rows.** For a split, each bar's or bucket's total is the metric over
  every split value at that position, from the query's grouping set without the split column
  (SQL `ROLLUP`), never the sum of the segments. For several metrics, the total is their sum.
- **A share is the segment divided by that total**, as a fraction (0.42 is 42%); it is empty when the
  total is 0 or undefined, and also when the total is no larger than the rounding error of adding
  its segments as floating-point numbers, so it may be 0. The total itself is always printed as
  computed. A 100% stack draws the shares and still prints and lists the values.
- A stack, plain or 100%, of a SQL metric that gives a number other than 0 over no rows, such as
  `coalesce(sum(amount), 99)`, or whose value over no rows could not be computed, shows no shares:
  a segment whose rows have only NULL inputs shows that number, which no share can tell from data.
  Every position shows "—" for its shares and keeps its values and totals (HM4063).
- Each series ends at its metric's horizon ([numbers.md](../numbers.md)). A bucket at or past the
  horizon of any stacked metric has no total and no shares, since a part of the whole is missing.
- `limit` keeps the top categories; each one's total still covers every split value.
- Filters and grain switches recompute totals and shares with the rest of the block: every grain in
  `grains` carries its own.

## What it draws

- Stacked bars print each position's total at the end of the bar (`$866K`) when the labels fit. A
  100% stack prints the same totals above bars that all reach 100%, so you see the part and the
  size of the whole together.
- A 100% stack gets a fixed value axis: 0%, 25%, 50%, 75% and 100% (0%, 50% and 100% on plots
  under 160 px tall, or horizontal bars under 240 px wide), so charts of shares read the same
  everywhere.
- Positive values stack upward and negative values downward from zero.
- The key above the plot names the series and wraps instead of shortening names. Stacked areas use
  direct labels at the line ends when they fit (the share in a 100% stack), and otherwise the key
  with the period above it, both updating as you hover.
- Hover, tap or the arrow keys show a tooltip with every series' value and share of the total, and
  the total below them. Screen readers get the same numbers in a hidden table with a Total column.
- Stacked areas and vertical stacked bars over time zoom like [line charts](line.md): drag across
  them, or hold Shift with the arrow keys and press Enter. Each zoomed bucket keeps the shares and
  total it had in the whole chart, and Reset zoom shows every bucket again.
- The plot keeps its height; a longer key makes the card taller.
- On narrow cards a stacked area's key shows each value with its share in a 100% stack (`$866K 47%`)
  and the period with the total (`Oct 2026 · Total $1.84M`).
- On touch screens a tapped bar or bucket stays selected after the finger lifts; a tap outside
  the chart clears it.

## Checks

| Code     | When                                                                                                                                                                        | Fix                                                                                                                                                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HM4001` | Error. `stack: percent`, or one bar of shares, on a metric whose parts do not add up to its total: an average, a ratio, a distinct count, a median, a min or max over time. | For a 100% stack, stack a sum or a count, or use `stack: true` (the fix, marked unsafe). For one bar of shares, show a sum or a count, or add `by` for a bar per category; there is no automatic fix. |
| `HM4060` | Warning. `stack: true` on such a metric with a split or next to other metrics.                                                                                              | Remove `stack` to draw the series side by side (the fix), or stack the additive metric.                                                                                                               |
| `HM4062` | Error. Stacked metrics in different units or currencies (revenue with order counts, USD with EUR), plain or 100%.                                                           | Set `stack: false` (the fix, marked unsafe), or stack metrics of one unit.                                                                                                                            |
| `HM4061` | Build warning. A 100% stack has negative values, so the shares no longer add up to 100%.                                                                                    | Use `stack: true` or grouped bars, or a metric that cannot be negative.                                                                                                                               |
| `HM4063` | Build note. A stack of a SQL metric with a nonzero or unknown value over no rows shows no shares.                                                                           | Make the SQL give 0 or NULL over no rows, or show the metric unstacked.                                                                                                                               |

Stacking one metric without a split draws one series, so there is nothing to check.

## Targets

A stacked area or bar draws the total target over the stack ([line](line.md#targets),
[bar](bar.md#targets)); a per-series target would sit on a stacked segment, so it is in the tooltip
only. A 100% stack draws no target, since its axis is a share.
