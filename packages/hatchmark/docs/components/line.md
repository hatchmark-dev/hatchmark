# Line and area

A metric over time, as lines or filled areas.

```yaml
type: line
title: Revenue reached a record in October
metrics: [revenue]
grain: month
span: 8
```

## Options

| Field                           | Type                   | Default       | Description                                                                     |
| ------------------------------- | ---------------------- | ------------- | ------------------------------------------------------------------------------- |
| `type`                          | `line`, `area`         | required      | `area` fills under each line.                                                   |
| `metrics`                       | 1–8 metric names       | required      | One line each, on one axis, so pick metrics with the same unit.                 |
| `grain`                         | `day` … `year`         | required      | The time bucket. `{ unit: year, anchor: 07-01 }` moves its start.               |
| `grains`                        | 2–6 grains             | none          | Grains the card switches between; `grain` is shown first.                       |
| `split`                         | column                 | none          | One line per value of the column. Needs exactly one metric.                     |
| `split_order`                   | list of split values   | largest first | With `split`: the order to draw and key the lines. See [Stacked](stacked.md).   |
| `stack`                         | `true`, `"percent"`    | `false`       | `area` only: stack the areas, or stack them to 100%. See [Stacked](stacked.md). |
| `edges`                         | `snap`, `clip`         | `snap`        | How the first bucket meets the window. See [Partial buckets](#partial-buckets). |
| `incomplete`                    | `mark`, `hide`, `show` | `mark`        | Buckets the data covers only part of. See [Partial buckets](#partial-buckets).  |
| `groups`                        | list                   | none          | Series that belong together share a hue. See [Series groups](groups.md).        |
| `facet`                         | column                 | none          | Repeat the chart per value. See [Small multiples](facet.md).                    |
| `target`                        | target id              | none          | Draw one of the metric's [targets](#targets).                                   |
| `span`, `height`, `title`, `id` |                        |               | As for [every block](../reference/dashboards.md#blocks). `span` defaults to 12. |

## Examples

### Split by a column

```yaml
type: line
title: Asia-Pacific is the fastest-growing region
metrics: [revenue]
grain: month
split: region
```

### Let readers switch the grain

```yaml
type: line
metrics: [orders]
grain: week
grains: [week, month, quarter]
```

The card header gets a "Week · Month · Quarter" switch. Every grain is built ahead of time.

### Stacked area

```yaml
type: area
metrics: [revenue]
grain: month
split: channel
stack: true
```

## Partial buckets

- `edges: snap` starts the window at the start of the bucket it falls in, so the first week of
  "last 30 days" is a whole week. `clip` keeps the window's own start and marks that week partial.
- `incomplete: mark` keeps buckets the data covers only partly and names them "in progress (3 of 7
  days)". `hide` leaves them out. `show` draws them like the others (HM4014).

## Targets

`target: plan` names one of the metric's [targets](../reference/metrics.md#targets) and draws it as a dashed
line, keyed "-- FY plan", so it reads as a target without relying on colour.

```yaml
type: line
metrics: [revenue]
grain: month
target: plan
```

- Each series with a target gets its own dashed line. In the partial bucket a hollow diamond marks
  the pace so far.
- With `split`, each line has a target when the target table has the split column. The total's
  target is drawn only where the chart shows a total: a stacked area or a single series.
- A target a filter, segment or grain can't follow draws nothing, and the key says why.
- The tooltip adds the target, the pace and the attainment.

## Annotations

`annotations` marks days and spans of days on the time axis: a holiday, a launch, a gap in the
data, a recession.

```yaml
type: line
title: Black Friday brought in three times a usual day
metrics: [revenue]
grain: day
annotations:
  - date: 2026-11-27
    label: Black Friday
    description: Doorbuster prices ran from midnight to noon Eastern.
  - from: 2026-11-16
    to: 2026-11-29
    label: Holiday sale
```

| Field         | Meaning                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| `date`        | The day marked. Use either `date`, or `from` and `to`.                                 |
| `from`, `to`  | First and last day of a span, both inclusive.                                          |
| `label`       | Short text beside the mark, up to 60 characters.                                       |
| `description` | Optional. A sentence the tooltip, the keyboard readout and the screen-reader text add. |

At most 20 per chart. They work on line and area charts and on vertical bars with `grain`.

- A day is a dashed rule through the bucket that holds it; a span shades every bucket it covers,
  from the start of the first to the end of the last. On a bar chart the rule stops above the bar
  and its value.
- Labels sit in a row above the plot, beside the rule or at the start of the band, on the side with
  room. Labels that would collide take a second row. When a label still doesn't fit whole, as on a
  narrow card or a phone, every mark is numbered instead and the full labels, each with its date,
  are listed under the chart, or under the grid of small multiples.
- Hovering, tapping or stepping with the arrow keys onto a marked bucket shows the label, its date
  and the description in the tooltip, also on charts that otherwise show their values in the
  readout above the plot, and adds them to what a screen reader announces. The chart's description
  lists every mark in the window.
- The marks follow the chart: a grain switch, a period preset, a custom range or a zoom places them
  on the buckets shown, and marks outside the window are left out. Small multiples draw them
  in every panel and label them in the first row.

## Behavior

- Up to six lines are labelled at their ends with name and latest value. More lines, or a narrow
  plot, get a key above the plot instead.
- Hover, tap or the arrow keys show every line's value at a date.
- Drag across the plot to zoom, or select buckets with Shift and the arrow keys, then press Enter.
  Use Reset zoom, Escape or a double-click to return to the full chart. The zoom is kept in the URL.
- Missing values leave a gap. A window with no data keeps the axis and says so.

## Checks

| Code   | When                                                                         |
| ------ | ---------------------------------------------------------------------------- |
| HM2024 | `span` is under 3; the chart is drawn 3 columns wide.                        |
| HM3007 | `grain` is not one of `grains`.                                              |
| HM4014 | `incomplete: show` draws a partial last bucket of a flow metric as complete. |

`hatchmark explain <code>` explains a check and how to fix it.
