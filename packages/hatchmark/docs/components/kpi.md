# KPI

A headline number with its change against the previous period.

```yaml
type: kpi
metric: revenue
sparkline: true
```

## Options

| Field       | Type                                       | Default            | Description                                              |
| ----------- | ------------------------------------------ | ------------------ | -------------------------------------------------------- |
| `metric`    | metric name                                | required           | The number to show. Its `label` is the card label.       |
| `title`     | string                                     | the metric's label | The card label.                                          |
| `compare`   | `previous_period`, `previous_year`, `none` | dashboard's        | What the change is measured against.                     |
| `sparkline` | boolean                                    | `false`            | A small line of the metric by month.                     |
| `target`    | target id                                  | none               | Progress toward one of the metric's [targets](#targets). |
| `span`      | 1–12                                       | `3`                | Width in the 12-column grid; four KPIs fill a row.       |
| `height`    | `compact`, `default`, `tall`               | `default`          | Size of the figure and the sparkline.                    |
| `id`        | snake_case                                 | `kpi_<index>`      | Stable id for links and `render --block`.                |

## Examples

### Compare with last year

```yaml
type: kpi
metric: revenue
compare: previous_year
```

### Match the question

A KPI computes its metric over the page's whole range: under the default `last_12_months` a sum
is a 12-month total, and an average or a ratio is its value across those 12 months. When readers
ask how the latest week went, give the page that range, so the card reads the last complete week
against the week before:

```yaml
period:
  asOf: latest_data
  range: { last_complete: week }
  compare: previous_period
blocks:
  - type: kpi
    metric: revenue
```

Every time-aware block reads the page's range, so keep a long trend on its own page. A chart's
buckets can move its edges: a weekly chart starts on the first day of the week that holds the
range's first day, unless the block sets `edges: clip` (see
[how Hatchmark computes numbers](../reference/numbers.md#time)). When a page keeps a long range,
name it in the title, so the number reads right without the subtitle:

```yaml
type: kpi
metric: revenue
title: Revenue, last 12 months
```

### A strip of KPIs

Consecutive KPIs share one card and line up their figures.

```yaml
- type: kpi
  metric: revenue
  sparkline: true
- type: kpi
  metric: orders
  sparkline: true
- type: kpi
  metric: avg_order_value
  sparkline: true
```

### Lower is better

The colour of the change follows the metric's `better`. With `better: down` in the metric file, a
fall shows in the good colour and the card says "lower is better".

```yaml
type: kpi
metric: refund_rate
```

## Targets

`target: plan` names one of the metric's [targets](../reference/metrics.md#targets). The card adds the
attainment, a progress bar and the target itself.

```yaml
type: kpi
metric: revenue
target: plan
```

- While the period runs, attainment is measured against the pace: "103% of pace". After it ends,
  against the target: "112% of target".
- The bar fills to the value, with the target as a tick. Past the target, the surplus is drawn in
  a lighter shade.
- Good or bad follows the metric's `better`, so with `better: down` staying under a ceiling is good.
- When there is nothing to compare, the card says why, such as "No FY plan for this period".

## Reading a KPI

The note names the comparison: "vs $5.58M in Sep". With no earlier value it says
"No Sep data to compare".

When a KPI reads a single [snapshot](../reference/numbers.md#snapshots), the note names the
snapshot it read rather than the whole window. It shows the year for whole calendar years, the
month for whole months, or the day otherwise. If there's no snapshot at the window's edge, the
note names the one used instead. With no comparison it names the current snapshot.

If the metric has a [description](../reference/metrics.md), hover over or focus the underlined KPI
label to read it. On a touch screen, tap the label to open it inline; tap it again or tap elsewhere
to close it.

## Behavior

- The change shows an arrow and a sign: `▲ +10.0%`. Percent metrics change in percentage points:
  `▲ +0.27 pp`.
- Large currency values switch to compact notation (`$6.14M`) unless the metric's format says
  otherwise.
- A period with no data shows `—` and "No data in this period". A real zero shows `$0`.
- KPIs beside a taller chart stretch to its height. On phones, the strip wraps.
- On phones a KPI's label shows on up to two lines, and a longer one ends with an ellipsis with the
  full label as its title.
- Hover, tap or focus the sparkline and use the arrow keys to read each month's value.

## Checks

| Code   | When                                                                                  |
| ------ | ------------------------------------------------------------------------------------- |
| HM2028 | A KPI in a strip is set lower than the tallest `height` in it, so it is drawn taller. |
| HM5080 | KPIs beside a taller chart leave most of their row empty. The help suggests a fix.    |
| HM5081 | A KPI label wraps past two lines on phones, so its end is cut.                        |

`hatchmark explain <code>` explains a check and how to fix it.
