# Series groups

`groups` marks which series of a chart belong together, such as actual, target and forecast. A
group's series share one hue and step through its lightness, in the order you list them.

```yaml
type: line
title: Revenue is tracking 4% above target
metrics: [revenue, revenue_target, revenue_forecast]
grain: month
groups:
  - label: Revenue
    series: [revenue, revenue_target, revenue_forecast]
```

## Options

`groups` works on `line`, `area` and `bar` blocks, plain or stacked. It is a list of up to 3 groups:

| Field    | Type       | Description                                                                                          |
| -------- | ---------- | ---------------------------------------------------------------------------------------------------- |
| `label`  | string     | The group's name in the key, the tooltip and the data table.                                         |
| `series` | 2–3 series | Lead series first: names from `metrics`, or with `split` the split values. A series is in one group. |

## Examples

### Group split values

With `split`, name the values as the chart labels them. A null value is `(empty)`.

```yaml
type: bar
title: Online channels bring two thirds of revenue in every region
metrics: [revenue]
by: region
split: channel
stack: true
groups:
  - label: Online
    series: [Online store, Marketplace]
  - label: Offline
    series: [Retail partners, Wholesale]
```

## Behavior

- The first group takes the blue family, the second pink and red, the third green. Series outside
  every group keep the usual colours and never share a hue with a group.
- A series keeps its colour when other members have no data, so colours don't shift between periods.
- A group's series sit together in the key, the stack, the bars and the tooltip, in the order listed.
- Grouping changes colours and order only. Values, totals and shares are the same.
- Every step stays legible against the card in light and dark, and distinct under common colour
  vision deficiencies ([theme.md](../guides/theme.md)).

## Checks

| Code   | When                                                                                  |
| ------ | ------------------------------------------------------------------------------------- |
| HM2027 | A group names a metric not in `metrics`, or a split value with no rows in the source. |
| HM3011 | A series is in two groups, or twice in one.                                           |
| HM5030 | A group has more than 3 series.                                                       |
| HM5031 | `groups` on a chart with one series.                                                  |
| HM5032 | More than 3 groups.                                                                   |

`hatchmark explain <code>` explains a check and how to fix it.
