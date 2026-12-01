# Stacked and 100% stacked

Bar and area charts that stack their series, so each stack shows a total and its parts.
`stack: percent` stacks them to 100%, so each part reads as a share.

```yaml
type: bar
title: Marketplaces matter more outside North America
metrics: [revenue]
by: region
split: channel
stack: percent
```

## Options

| Field         | Type                         | Default       | Description                                                                                                              |
| ------------- | ---------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `stack`       | `true`, `"percent"`, `false` | `false`       | On `bar` and `area`: stack the series, or stack them to 100%.                                                            |
| `split`       | column                       | none          | The usual way to get parts: one metric split by a column.                                                                |
| `metrics`     | metric names                 |               | Several metrics stack too, when they are parts of one whole in one unit.                                                 |
| `split_order` | list of split values         | largest first | With `split`: the split values in stack order, first at the bottom, such as `[Coal, Natural gas, Nuclear, Wind, Solar]`. |

Series stack in the order the block gives them: metrics as `metrics` lists them, and split values as
`split_order` lists them, with any values it leaves out following largest first. Without
`split_order`, split values stack largest first, at the bottom. Tooltips list the series in the
same order when `split_order` is set, and by value otherwise. [Groups](groups.md) then place each
group's members together in the group's order, where its first member would be.
`split_order` is an ordering hint: a listed value with no rows in the current data is skipped
without a warning, and values it leaves out follow in the default order.

Every other field is the [bar](bar.md) or [area](line.md) block's.

## Examples

### Stacked areas over time

```yaml
type: area
metrics: [revenue]
grain: month
split: channel
stack: true
```

### Parts of one whole

```yaml
type: bar
metrics: [gross_revenue, refunds]
grain: month
stack: true
```

## One bar of shares

A `bar` with `split` and neither `by` nor `grain` is one bar for the whole period, stacked to
100%, with a key that lists each part's value and share and the total.

```yaml
type: bar
title: Why payments were declined
metrics: [declines]
split: decline_reason
```

- It always stacks to 100%. It doesn't take `orientation`, `sort`, `limit`, `target` or `facet`
  (HM3007).
- The five largest parts show, largest first; the rest fold into "Other (n more)". `split_order`
  orders those five, and Other stays last; it does not choose which parts show.

## How the numbers work

- A stack's total is recomputed from rows (SQL `ROLLUP`), never summed from the parts. With several
  metrics, the total is their sum.
- A share is the part divided by that total. It is empty when the total is 0.
- A 100% stack needs a metric whose parts add up: a sum or a count (HM4001).
- A bucket past any stacked metric's [horizon](../reference/numbers.md) has no total and no shares, since a
  part is missing.
- `limit` keeps the top categories; each one's total still covers every split value.

## Behavior

- Stacked bars print each total at the end of the bar when it fits. A 100% stack prints the totals
  too, so you see the parts and the size of the whole.
- A 100% stack has a fixed axis: 0%, 25%, 50%, 75%, 100%.
- Negative values stack downward from zero. A 100% stacked area is the exception: it draws each
  part as its share of the positive values and a negative part at zero, so the stack fills 0–100%
  wherever a part is positive, and a bucket with no positive part draws nothing. The tooltip still
  shows the real value and share.
- The tooltip lists every series with its value and share, and the total.
- Stacked areas and vertical stacked bars over time [zoom like line charts](line.md#behavior).
  Each bucket keeps its values, shares and total.

## Targets

A stacked area or bar draws the total's target over the stack ([line](line.md#targets),
[bar](bar.md#targets)). Per-series targets are in the tooltip only. A 100% stack draws no target.

## Checks

| Code   | When                                                                                                                                          |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| HM4001 | Error. A 100% stack or one bar of shares on a metric whose parts don't add up: an average, a ratio, a distinct count, a median, a min or max. |
| HM4060 | Warning. `stack: true` on such a metric with a split or beside other metrics.                                                                 |
| HM4062 | Error. Stacked metrics in different units or currencies.                                                                                      |
| HM4061 | Warning. A 100% stack has negative values, so the shares no longer add up to 100%. Also reported when only a filter value or a pick has them. |
| HM4063 | Note. A SQL metric that isn't 0 or NULL over no rows shows no shares.                                                                         |
| HM3007 | `orientation`, `sort`, `limit`, `target` or `facet` on one bar of shares.                                                                     |

`hatchmark explain <code>` explains a check and how to fix it.
