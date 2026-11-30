# Small multiples

`facet` repeats a line, area or bar chart once per value of a column, as a grid of small panels.
Every panel has the same axis and the same value scale, so the panels compare at a glance: which
market grows fastest, where the mix differs, which one is flat.

```yaml
type: line
title: The United States still brings most of the growth
metrics: [revenue]
grain: month
facet: country
```

| Field   | Meaning                                                                                                      |
| ------- | ------------------------------------------------------------------------------------------------------------ |
| `facet` | On `line`, `area` and `bar` blocks: the column whose values each get a panel, such as `country` or `region`. |

Every other field is the [line, area](line.md) or [bar](bar.md) block's. With `split` or several
`metrics`, every panel draws the same series in the same colours, with one key above the grid:

```yaml
type: area
title: Organic search carries a larger share in EMEA
metrics: [revenue]
grain: month
split: channel
stack: percent
facet: region
```

## What it draws

- Panels are ordered largest first by the first metric over the period, ties by value. A null
  value is a panel of its own, `(empty)`.
- Up to 9 panels. Past that, the 8 largest values show and the rest share one `Other (n more)`
  panel, last. Other is recomputed from the rows of the values it holds, never added up from the
  panels, so a rate or an average in Other is the rate or average over those rows.
- A metric that cannot be recomputed from groups (a distinct count, a median, a SQL metric that is
  not additive) gets no Other panel: the 8 largest values show and the card says how many more
  were left out. A custom date range can't build such a metric from daily totals, so its panels
  show no values and fall back to the order of the values themselves, not largest first. Pick a
  preset to rank them.
- Every panel shares the block's axis: the same time buckets, or the same categories, chosen and
  ordered for the whole chart (`sort` and `limit` apply to the whole chart, not per panel).
- One value scale spans every panel, Other included, so equal heights mean equal values.
- Each panel names its value and, for one series, its latest value. Every panel labels its time or
  category axis, so a panel reads on its own when the rows below it are scrolled out of view; only
  the first panel in each row labels the value axis. An in-progress last period is named once,
  under the card's subtitle.
- Hovering or tapping a panel moves every panel to that period: each panel's header shows its
  value there, and the first panel names the period. With several series, the hovered panel's
  tooltip lists them.
- A faceted line, area or vertical time-bar chart zooms like [line charts](line.md): a drag or
  Shift+arrow selection on any panel zooms every panel to the same buckets, on one value scale
  redrawn over the zoomed values, and each panel's latest value becomes the zoomed range's last.
- The grid fits the card: up to 4 columns on wide cards, 2 on phones, and a single column for
  horizontal bars on narrow cards. Panels fill rows evenly, such as 2 + 2 rather than 3 + 1.
- The card's data table lists every panel's values, and screen readers get one description of the
  whole grid.

## Limits

- `facet` may not name the column the chart already uses for `split` or `by` (HM3007).
- A faceted chart takes no `grains` or `target` yet (HM3007), and a bar with `split` but neither
  `by` nor `grain` (one bar of shares) cannot be faceted.
- The facet column is a source column like `by` and `split`, and queries may group by it.
