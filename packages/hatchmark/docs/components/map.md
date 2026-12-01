# Map

One metric per region, as a filled map or as circles, with a ranked bar list of the same values
beside it, or one category per region, such as a status or an owner, in its own colour. Regions are
US states, US counties, countries, or the divisions of nine countries.

```yaml
type: map
title: Revenue per customer by state
geo: us-states
region: state
value: revenue_per_customer
```

## Options

| Field                           | Type                          | Default             | Description                                                                                      |
| ------------------------------- | ----------------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| `geo`                           | geography                     | required            | `us-states`, `us-counties`, `world-countries`, or a [country's divisions](#countries).           |
| `region`                        | column                        | required            | Each row's region: a code or a name. See [geo.md](../reference/geo.md#matching-rows-to-regions). |
| `value`                         | metric or column name         | required            | The metric that colours the regions, or a text column to colour by category.                     |
| `values`                        | 2–4 metric names              | none                | Instead of `value`: metrics the card switches between.                                           |
| `shape`                         | `regions`, `tiles`, `symbols` | `regions`           | Boundaries, an equal tile per state, or a circle sized by the value.                             |
| `tile`                          | `square`, `hex`               | `square`            | The tile shape, with `shape: tiles`.                                                             |
| `focus`                         | preset or country list        | none                | `world-countries` only: frame a region, such as `europe`.                                        |
| `scale`                         | object                        | quantile, 5 classes | How values become colour classes. See [Scale](#scale).                                           |
| `pair`                          | `bars`, `none`                | `bars`              | The ranked bar list beside the map, or the map alone.                                            |
| `missing`                       | `hatch`                       | `hatch`             | Regions without a value are crosshatched.                                                        |
| `span`, `height`, `title`, `id` |                               |                     | As for [every block](../reference/dashboards.md#blocks).                                         |

Each region is computed once from every row that names it, so `CA`, `California` and `06` count
each customer once. Rows that name no region, an ambiguous one or one the map doesn't draw are left
out, with a warning and a note under the map.

## Examples

### Switch between metrics

```yaml
type: map
title: Where card payments come from
geo: world-countries
region: issuer_country
values: [payment_volume, auth_rate, chargeback_rate]
```

The card gets one button per metric. Each is drawn as its own map would be, with its own classes,
legend and bar list, all built ahead of time. The chosen metric is kept in the URL as
`?metric.<block id>=<metric>`, so a reload or a shared link opens on it; the first metric is left out.

### Colour by a category

```yaml
type: map
title: Who uses the euro
geo: world-countries
region: iso3
value: euro_status
focus: [AUT, BEL, BGR, DNK, POL, NOR, MNE, GBR]
```

When `value` names a text or yes/no column instead of a metric, each region takes the colour of
its value: one colour per value, the values with the most regions first, and past eight colours the
rest share a grey Other. The legend lists each value with its count of regions, the list beside the
map groups the regions under their value, and the tooltip and table show the value, a region in
Other included. A region with no row, or a blank value (empty or only spaces), is crosshatched as
no data.

The column is read from the one source that has both it and the `region` column, over all its
rows, narrowed by the page's filters and picks. Give each region one row, or one value across its
rows: a region whose rows disagree takes the value most of them have (HM4096). A metric of the
same name wins, and a column of numbers needs a metric over it (HM2069).

### A region of the world

```yaml
type: map
title: Conversion rate across Europe
geo: world-countries
region: country
value: conversion_rate
focus: europe
```

The map frames the region and draws the countries around it as faint context. Rows outside the
focus are counted in their own note, with no warning. `focus` also takes a list of ISO codes or
names, such as `[DEU, FRA, ITA]`.

Presets are the UN M49 regions and sub-regions (`europe`, `south-eastern-asia`, …), `eu27` and
`mena`; [geo.md](../reference/geo.md#focus-presets) lists them all.

### Tile grid

```yaml
type: map
geo: us-states
shape: tiles
region: state
value: revenue_per_customer
```

One equal tile per state, so Rhode Island weighs as much as Texas. Suits rates and rankings; use
boundaries when geography matters.

### Totals as circles

```yaml
type: map
title: Revenue by state
geo: us-states
shape: symbols
region: state
value: revenue
```

A filled map of a total mostly shows where people are (HM5040). Circles whose area is the value
show how much each region contributes. Use a metric that adds up and is zero or more.

### US counties

```yaml
type: map
title: Unemployment rate by county
geo: us-counties
region: county_fips
value: unemployment_rate
```

Counties match by 5-digit FIPS code, or by name with the state (`Los Angeles County, CA`); a name
alone repeats across states and never matches. For a rate, the bar list ranks counties of 20,000
people or more.

## Countries

| `geo`               | Regions                                       |
| ------------------- | --------------------------------------------- |
| `canada-provinces`  | 10 provinces and 3 territories                |
| `uk-nations`        | England, Scotland, Wales and Northern Ireland |
| `uk-regions`        | The 12 ITL1 regions                           |
| `germany-states`    | 16 states                                     |
| `france-regions`    | 13 metropolitan and 5 overseas regions        |
| `australia-states`  | 6 states and 2 territories                    |
| `india-states`      | 28 states and 8 union territories             |
| `brazil-states`     | 26 states and the Federal District            |
| `mexico-states`     | 31 states and Mexico City                     |
| `japan-prefectures` | 47 prefectures                                |

Regions match by ISO 3166-2 code, the statistics office's code, or a name in English or the local
language (`Bavaria` or `Bayern`). [geo.md](../reference/geo.md) lists every form.

## Scale

| Field      | Type                              | Default    | Description                                             |
| ---------- | --------------------------------- | ---------- | ------------------------------------------------------- |
| `type`     | `quantile`, `threshold`, `linear` | `quantile` | Equal counts, fixed breaks, or equal widths.            |
| `classes`  | 3–7                               | `5`        | Number of classes. With `breaks`, breaks + 1.           |
| `breaks`   | ascending numbers                 | none       | Class boundaries for `threshold`, in the metric's unit. |
| `midpoint` | number                            | none       | Diverging scale, for change or a gap to a target.       |

Scales run from pale to dark in one hue, or through grey between two hues, never red and green.
With `better: down`, a diverging scale swaps the hues above and below the midpoint, so lower
values take the good colour.
`breaks` and `midpoint` don't work with `values`.

## Behavior

- A legend above the map labels every class boundary, plus a "No data" swatch while a region on
  the map has no data. On a card too narrow for every label, it keeps its text size and labels
  fewer boundaries, down to the first and last.
- A category map's legend lists every value with its count of regions, then "No data" while a
  region on the map has none.
- Hovering a region or a bar list row highlights both, with the value, the rank and, for a total,
  the share. The arrow keys step through regions in rank order.
- The US map puts Alaska, Hawaii and Puerto Rico in insets. On the world map, countries too small
  to draw, such as Singapore or Malta, are dots at their location.
- An inset your data never mentions is left off the map. When no row of the block's sources names
  a region in an inset, over all time and before any filter, the map draws neither the inset nor its
  frame, and the rest of the map takes the space where it can. A US map of data without Puerto Rico
  shows no Puerto Rico box, and a France map of mainland data shows no overseas column. An inset
  that has rows, but none in the current period or under the current filters, stays on the map as
  "No data". On `us-counties` an inset stays while any of its counties, current or retired, has
  rows. When no row names a region the map draws, every inset stays. A tile map follows the same
  rule for the Alaska, Hawaii and Puerto Rico tiles, so data without Puerto Rico has no Puerto Rico
  tile.
- The smallest regions of the US and country maps, such as DC, Delhi or Mexico City, get a label
  with a leader line beside the map: US states by their postal code, other regions by name, wrapped
  onto up to three lines. Where the card is too narrow for a label, the region keeps a 24 px hover
  and tap target.
- An inset frame that holds one region is that region's hover and tap target. Okinawa carries its
  name inside its frame, and France's overseas regions under theirs where the map is wide enough.
- A note under the map counts the rows that aren't on it: "Not on the map: 15 rows with Guam, Narnia."
- `build --json` and `check --json` carry the full match report under `maps`.

## Checks

| Code   | When                                                                                                                                           |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| HM5040 | `value` is a total on a filled map, so it mostly repeats population.                                                                           |
| HM5041 | Values match no region; the warning lists the closest ones.                                                                                    |
| HM5042 | A value could name more than one region, such as "Congo".                                                                                      |
| HM5043 | Values name regions the map doesn't draw, such as Guam on `us-states` or Antarctica.                                                           |
| HM5044 | `shape: symbols` sized by a metric that doesn't add up.                                                                                        |
| HM5045 | A symbol map's metric is negative in some regions.                                                                                             |
| HM5046 | Threshold breaks miss every value under a period or filter choice, so the map shows one colour.                                                |
| HM2032 | A threshold midpoint leaves more classes on one side.                                                                                          |
| HM2033 | `shape: tiles` on a geography other than `us-states`.                                                                                          |
| HM2034 | `tile` on a map that draws boundaries.                                                                                                         |
| HM2036 | `scale` on a symbol map.                                                                                                                       |
| HM2068 | `value` names a column that more than one source has beside the `region` column.                                                               |
| HM2069 | `value` names a column of numbers.                                                                                                             |
| HM4096 | A region's rows hold more than one value of the category column.                                                                               |
| HM2037 | `shape: symbols` on `us-counties`.                                                                                                             |
| HM2057 | `focus` names an unknown preset or country, or one twice.                                                                                      |
| HM2058 | `focus` on a map other than `world-countries`, or on a tile map.                                                                               |
| HM3001 | Neither `value` nor `values`.                                                                                                                  |
| HM3007 | Both `value` and `values`, `breaks` or `midpoint` with `values`, scale fields that disagree, or `scale` or `shape: symbols` on a category map. |

`hatchmark explain <code>` explains a check and how to fix it.
