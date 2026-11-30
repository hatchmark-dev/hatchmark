# Scatter

Two metrics per category as points, with an optional third as the point's area (a bubble chart).

```yaml
type: scatter
title: Bigger markets do not mean bigger baskets
x: orders
y: avg_order_value
by: country
size: revenue
limit: 50
```

## Options

| Field                           | Type        | Default          | Description                                                       |
| ------------------------------- | ----------- | ---------------- | ----------------------------------------------------------------- |
| `x`                             | metric name | required         | The horizontal axis.                                              |
| `y`                             | metric name | required         | The vertical axis. Use a different metric from `x`.               |
| `by`                            | column      | required         | One point per value. A null value is a point, "(empty)".          |
| `size`                          | metric name | none             | Each point's area. A third metric that is zero or more.           |
| `color`                         | column      | none             | Colour the points by a column, with a key. See [Colour](#colour). |
| `limit`                         | 1–5,000     | all, up to 5,000 | Points kept, largest first by `size`, else by `y`.                |
| `span`, `height`, `title`, `id` |             |                  | As for [every block](../reference/dashboards.md#blocks).                    |

Each metric is computed per category from its rows, as in a table, so a ratio is the category's
real ratio. All three metrics end on the same day, the earliest horizon among their sources, so a
point never pairs data one metric has with days another lacks. A scatter needs no time column.

## Examples

### Dots without size

```yaml
type: scatter
x: sessions
y: conversion_rate
by: landing_page
```

## Colour

`color` colours each point by a column and adds a key, so a group stands out without a chart per
group.

```yaml
type: scatter
x: payment_volume
y: auth_rate
by: issuer_country
size: payments
color: region
```

- Each value takes one of the eight series colours, most points first. Past eight, the rest share a
  grey "Other (N more)".
- Pick a column with one value per category, such as a region for a country. A category with rows
  under several values becomes one point per value (HM4072).

## Behavior

- Axes start at zero only when zero is close to the data; otherwise they span the data.
- Up to five points are named on the plot: the largest by size, or the extremes without size.
  Every point's name is in its tooltip.
- Hover or tap a point to read x, y and size; the arrow keys step through points from left to right.
- With `limit` the subtitle says "top 50 of 212", and how many categories had no value to place.
- Thousands of points stay quick to load and to hover.

## Checks

| Code   | When                                                                     |
| ------ | ------------------------------------------------------------------------ |
| HM5020 | `x` and `y` are the same metric.                                         |
| HM5021 | `size` repeats `x` or `y`.                                               |
| HM4070 | Some points have no `x` or `y` value, so they are left out.              |
| HM4071 | `size` has negative values; those points are drawn at the smallest size. |
| HM4072 | A category is drawn as several points, one per `color` value.            |
| HM5022 | More than 5,000 points and no `limit`; the 5,000 largest are drawn.      |
| HM2024 | `span` is under 3; the chart is drawn 3 columns wide.                    |

`hatchmark explain <code>` explains a check and how to fix it.
