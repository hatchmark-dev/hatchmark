# Bar

A metric by category or by time bucket, as vertical or horizontal bars.

```yaml
type: bar
title: Organic search brings in the most revenue
metrics: [revenue]
by: channel
orientation: horizontal
sort:
  by: revenue
  order: desc
limit: 10
span: 4
```

## Options

| Field                           | Type                     | Default              | Description                                                                  |
| ------------------------------- | ------------------------ | -------------------- | ---------------------------------------------------------------------------- |
| `metrics`                       | 1–8 metric names         | required             | The bars. Several metrics are grouped side by side.                          |
| `by`                            | column                   | none                 | Categories on the axis. Use `by` or `grain`.                                 |
| `grain`                         | `day` … `year`           | none                 | Time buckets on the axis. Use `by` or `grain`.                               |
| `grains`                        | 2–6 grains               | none                 | Grains the card switches between; `grain` is the first shown.                |
| `split`                         | column                   | none                 | One bar segment or group per value of the column.                            |
| `split_order`                   | list of split values     | largest first        | With `split`: segment order, first at the bottom. See [Stacked](stacked.md). |
| `stack`                         | `true`, `"percent"`      | grouped              | Stack the series, or stack them to 100%. See [Stacked](stacked.md).          |
| `orientation`                   | `vertical`, `horizontal` | `vertical`           | Horizontal suits long names and rankings.                                    |
| `sort`                          | `{ by, order }`          | first metric, `desc` | With `by`: sort by a metric or the column. Time buckets keep time order.     |
| `limit`                         | 1–100                    | all                  | Keep the top N categories.                                                   |
| `groups`                        | list                     | none                 | Series that belong together share a hue. See [Series groups](groups.md).     |
| `facet`                         | column                   | none                 | Repeat the chart per value. See [Small multiples](facet.md).                 |
| `target`                        | target id                | none                 | Draw one of the metric's [targets](#targets).                                |
| `edges`                         | `snap`, `clip`           | `snap`               | With `grain`: how the first bucket meets the window, as for [line](line.md). |
| `incomplete`                    | `mark`, `hide`, `show`   | `mark`               | With `grain`: partial buckets, as for [line](line.md).                       |
| `span`, `height`, `title`, `id` |                          |                      | As for [every block](../reference/dashboards.md#blocks).                     |

## Examples

### Over time

```yaml
type: bar
title: Orders by month
metrics: [orders]
grain: month
```

### Several metrics

```yaml
type: bar
title: Orders and customers by region
metrics: [orders, customers]
by: region
```

### Split by a column

```yaml
type: bar
title: Revenue by month, by plan
metrics: [revenue]
grain: month
split: plan
stack: true
```

Without `by` or `grain`, `split` draws [one bar of shares](stacked.md#one-bar-of-shares).

Category bars (`by`) and a single bar of shares show the dates each metric reads, using the same
[window rules](../reference/numbers.md#time) as a KPI. If metrics read different windows, the
subtitle names each one. A range in progress includes the cutoff time. An all-time range shows
"through Oct 30, 2026" when it has a cutoff, or "all time" for a metric without a time column.

## Targets

`target: plan` names one of the metric's [targets](../reference/metrics.md#targets).

```yaml
type: bar
metrics: [revenue]
grain: month
target: plan
```

- A bar with a target gets a tick across it. A stacked bar gets one tick for its total, and a
  diamond marks the pace in a partial bucket.
- A target that isn't set per category is a target for the whole window. It is drawn as a dashed
  rule across the plot, and its attainment counts every category, even ones `limit` leaves out.
- The tooltip adds the target, the pace and the attainment.

Vertical bars with `grain` take `annotations` too: days and spans of days marked on the time axis ([annotations](line.md#annotations)).

## Behavior

- Values are printed on the bars when they fit (`$58.5K`), so most bar charts need no value axis.
  Stacked bars print the total.
- Long category names wrap to two lines on horizontal bars, and are cut with the full name on hover
  when they still don't fit.
- On phones, a category name under a vertical bar breaks onto at most two lines. When a name still
  doesn't fit, on vertical or horizontal bars, the chart is drawn as labelled rows instead: the full
  name above each bar, never cut. Small multiples keep their layout.
- A horizontal chart grows with its number of bars rather than scrolling. Set `limit` to show fewer;
  the subtitle then says "top 10 of 51".
- Hover, tap or the arrow keys show every series of a category in a tooltip. Stacked tooltips add
  each share and the total, recomputed from rows.
- Rows whose category is null form their own bar, "(empty)".

## Checks

| Code   | When                                                  |
| ------ | ----------------------------------------------------- |
| HM3007 | `edges` or `incomplete` is set on a bar with `by`.    |
| HM2024 | `span` is under 3; the chart is drawn 3 columns wide. |

`hatchmark explain <code>` explains a check and how to fix it.
