# Dashboards (dashboards/<name>.yaml)

A dashboard is one page: a title, a period, and blocks in reading order. Each lives in its own file
under `dashboards/`; the file name is the page's name and URL (`dashboards/sales.yaml` builds
`dist/sales/index.html`). Print the full JSON Schema with `hatchmark schema dashboard`.

```yaml
title: Global sales
description: Orders from every market, last 12 months against the 12 before.
period:
  asOf: latest_data
  range: last_12_months
  compare: previous_period
blocks:
  - type: kpi
    metric: revenue
    sparkline: true
  - type: kpi
    metric: orders
  - type: kpi
    metric: avg_order_value
  - type: kpi
    metric: refund_rate
  - type: line
    title: Revenue by month, by region
    metrics: [revenue]
    grain: month
    split: region
    span: 8
  - type: bar
    title: Revenue by channel
    metrics: [revenue]
    by: channel
    orientation: horizontal
    sort:
      by: revenue
      order: desc
    span: 4
  - type: table
    title: Top countries by revenue
    by: [country]
    metrics: [revenue, orders, avg_order_value, customers]
    percentOfTotal: [revenue]
    sort:
      by: revenue
      order: desc
    limit: 15
```

| Field         | Meaning                               |
| ------------- | ------------------------------------- |
| `title`       | The page heading.                     |
| `description` | Optional line under the title.        |
| `period`      | Optional; see [Period](#period).      |
| `filters`     | Optional; see [Filters](#filters).    |
| `blocks`      | One or more blocks, in reading order. |

## Period

Every block reads the same window.

| Field     | Values                                                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `asOf`    | `latest_data` (the last date in the data the dashboard reads), `latest_common_data` (the last date every source has) or a fixed `YYYY-MM-DD`, for builds that stay the same as data grows.             |
| `range`   | `last_7_days`, `last_30_days`, `last_90_days`, `last_12_months`, `month_to_date`, `quarter_to_date`, `year_to_date`, `last_complete_month`, `last_complete_quarter`, `last_complete_year`, `all_time`. |
| `compare` | `previous_period` (the previous calendar unit for calendar ranges, the same length just before for rolling ones), `previous_year` (the same span a year earlier) or `none`.                            |

Without `period`, a dashboard uses `{ asOf: latest_data, range: last_12_months, compare: previous_period }`.
Windows are calendar dates in the project time zone; [numbers.md](numbers.md#time) has the rules.

## Blocks

| `type`         | Shows                                                                 | Docs                                               |
| -------------- | --------------------------------------------------------------------- | -------------------------------------------------- |
| `kpi`          | One metric with its change. Consecutive KPIs share one strip.         | [components/kpi.md](components/kpi.md)             |
| `line`, `area` | Metrics over time.                                                    | [components/line.md](components/line.md)           |
| `bar`          | Metrics by category (`by`) or time bucket (`grain`).                  | [components/bar.md](components/bar.md)             |
| `table`        | Metrics by one to three columns, with a total row.                    | [components/table.md](components/table.md)         |
| `scatter`      | Two metrics per category as points, optionally sized by a third.      | [components/scatter.md](components/scatter.md)     |
| `map`          | Metrics per US state or country, with a ranked bar list.              | [components/map.md](components/map.md)             |
| `group`        | Blocks in a row or a column inside one grid cell, in one card or not. | [components/layout.md](components/layout.md)       |
| `bar_list`     | One metric by category as a ranked list with a bar on each row.       | [components/bar-list.md](components/bar-list.md)   |
| `cohort`       | Entities grouped by their first period, with the share kept after.    | [components/cohort.md](components/cohort.md)       |
| `text`         | Notes or a headline sentence with live metric values.                 | [components/text.md](components/text.md)           |
| `waterfall`    | A balance at the start of the period, the changes, and the end.       | [components/waterfall.md](components/waterfall.md) |

Fields every block takes:

| Field    | Meaning                                                                                                                                                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`     | Optional stable id, lowercase snake_case. Defaults to `<type>_<index>`.                                                                                                                                                                                                                     |
| `title`  | Optional card title. State the finding ("Revenue reached a record in October"); the subtitle Hatchmark adds says what is measured.                                                                                                                                                          |
| `span`   | Width in the 12-column grid, 1–12. Default 3 for `kpi` (four to a row) and 12 for the rest. Line, area, bar and scatter charts, bar lists and cohort grids take at least 3 columns; a smaller span gets warning HM2024 and is drawn 3 wide. Below 1024 px every block takes the full width. |
| `height` | Optional card height: `compact`, `default` (when unset) or `tall`. Every block type but `text`, `bar_list` and `cohort` takes it. See [Heights](#heights).                                                                                                                                  |

A `group` takes `title` and `span` but no `id` or `height`: its blocks keep their own.

Metric names in blocks are metric file names (see [metrics.md](metrics.md)); columns in `by`,
`split` and `facet` are source columns. `line`, `area` and `bar` blocks with several series take `groups` to colour
related series as one hue family ([components/groups.md](components/groups.md)), and take `facet`
to repeat the chart per value of a column as small multiples ([components/facet.md](components/facet.md)). `kpi`, `line`,
`area` and `bar` blocks take `target: <id>`, one of the targets of the block's metric (with several
metrics, the first that defines it; see [metrics.md](metrics.md#targets)). Each component shows it
its own way: see [KPI](components/kpi.md#targets), [line and area](components/line.md#targets)
and [bar](components/bar.md#targets).

### Heights

`height` picks one of three presets. There are no pixel heights: the theme sets each preset
separately for desktop and phone, so axis labels, keys, tooltips and KPI figures stay legible at
every preset.

```yaml
- type: line
  metrics: [revenue]
  grain: month
  height: tall
```

| Block                                     | What `height` sets                                                                                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `line`, `area`, vertical `bar`, `scatter` | The chart's height. A key above the plot adds to it.                                                                                                                                        |
| `pie`, `donut`                            | The chart's height, and how large the pie may grow. A key longer than the pie adds to it. On phones the card's width caps the pie, so `tall` adds no size there.                            |
| horizontal `bar`                          | The height its rows stretch to fill, within each preset's row limits (22–30, 28–36 or 28–48 px), so the number of bars sets most of the height. See [components/bar.md](components/bar.md). |
| `kpi`                                     | The figure and sparkline size. See [components/kpi.md](components/kpi.md).                                                                                                                  |
| `table`                                   | The rows shown before the table scrolls inside its card. See [components/table.md](components/table.md#long-tables).                                                                        |

In the West Coast theme a chart is 200, 280 or 400 px tall on desktop (`compact`, `default`, `tall`)
and 180, 230 or 320 px on phones; [theme.md](theme.md#block-heights) lists every value.

Cards side by side end level. On screens 1024 px and wider, the charts in one grid row are drawn at
the tallest preset among them, and a KPI strip at the tallest preset of its KPIs, so a compact
chart is never drawn beside a tall one. A group is as tall as its row, and the charts of a row
group count among the row's charts ([components/layout.md](components/layout.md)). A card set lower gets warning HM2028. Below 1024 px cards
stack, and every card, each KPI included, keeps its own preset. Tables keep their own height in any row.

A pixel value or another string is an error that lists the presets. `height` on a `text`,
`bar_list` or `cohort` block is an error with a safe fix that removes it, and on a table with
`overflow: page` it is warning HM2031 (see [diagnostics.md](diagnostics.md#card-height)).

## Filters

`filters` declares controls a reader can change: `select` on a column, `period` with a list of
ranges, `grain` with a list of grains, or `segment` with a list of segments.

A filter's `id` is its query parameter in the page URL, such as `?period=last_30_days`. The page
reads `theme` (`light` or `dark`) itself, so no filter may use that id (`HM2050`).

```yaml
filters:
  - type: select
    id: region
    label: Region
    column: region
    multiple: true
  - type: period
    id: period
    options: [last_30_days, last_12_months]
    default: last_12_months
  - type: grain
    id: grain
    options: [week, month, quarter]
    default: month
  - type: segment
    id: segments
    label: Audience
    segments: [paid_marketing, americas]
```

A `grain` filter draws one control in the page header. Choosing a grain switches every line, area
and bar block whose `grains` list it; the others keep their grain. Its `default` is shown first in
those blocks. A dashboard has at most one `grain` filter (`HM3007`).

Its accessible name is the filter's label followed by ", all charts", so screen readers tell it
apart from a chart's own grain switch. A grain option that no block lists switches nothing and is a
warning (`HM2025`).

A `period` filter draws a date control in the page header. `options` lists up to 12 presets, using
the same range values as `period.range` (`last_30_days`, `{ to_date: month }`,
`{ last_complete: quarter }`, ...). Each preset is listed once, even under another spelling, and
`default` must be one of them (`HM3007`). The `default` is what the page shows first, and it
replaces `period.range`. Unless `custom: false` is set, the control also offers a calendar where
a reader picks any start and end day within the data.

The built page stays static. Every preset is computed exactly at build time. Custom ranges are
added up in the browser from day-level totals embedded in the page. Metrics that can't be added up
from days (`count_distinct`, `median`, SQL metrics that are not `additive`) show "—" on a custom
range and ask the reader to pick a preset; check notes each one (`HM4041`). So does an additive SQL
metric whose SQL gives a number other than 0 over no rows, such as `coalesce(sum(amount), 99)`:
every day without rows would add that number. Build notes it (`HM4041`). The day-level data makes
the page bigger. Above 3 MB, build warns (`HM5002`) and names what weighs the most. Set
`custom: false` to embed only the presets.

The chosen period and grain are kept in the page's URL query under each filter's `id`
(`?period=last_7_days`, `?period=2026-03-01..2026-05-15` with the last day included, `?grain=week`;
a filter at its default is left out), so a reload or a shared link opens the same view. Links
between a project's pages carry these choices to every page with the same filter
([build.md](build.md#output)).

A `segment` filter draws one toggle button per segment in the page header (a segment is a named row
filter in `segments/<name>.yaml`: a `label` and a list of `filters`). A reader turns any of them on or off; the segments
on combine with AND and apply to every block, before anything else is computed. `segments` lists 1
to 4 segment names, each once, and the optional `default` lists the ones on when the page opens
(none by default). A dashboard has at most one `segment` filter (`HM3007`). An unknown segment is
`HM2021`, and a block reading several sources of which only some have a segment's columns is
`HM2013`. A segment whose columns none of the dashboard's sources have would change nothing, and
is warning `HM2030` (so is a `select` filter on such a column). Segments may use `in_table` and
`not_in_table`; their key columns follow the same type rule as in metrics (`HM2029`). A key table that is a
`lookup` source isn't evaluated yet: a block whose sources the segment applies to is left out with
`HM4023`, and blocks whose sources it can't apply to are unaffected.

Build runs the dashboard once per combination of segments (at most 16), with each combination's
period presets and day-level data when the dashboard also has a `period` filter, so every number
on the page is exact. The combinations count toward the page weight warning (`HM5002`). The
combination is kept in the URL under the filter's `id` (`?segments=paid_marketing,americas`,
`?segments=` for none when the default has some on).

A `select` filter draws a button in the page header that names the filter and the values the page
shows, such as "Region West", or "Region All" for every row. It keeps the rows whose `column` equals
the chosen value, in every block whose sources have that column. `label` defaults to the column
name. The button opens a list of "All" and every value the column holds in those sources, over all
rows: numbers in ascending order, text in the project locale's order. Rows whose value is null or
empty text show under "All" only. A `default` no row holds is still listed, with no rows. Lists of 9
values or more open with a search field. The list works with the keyboard (arrow keys, Home, End,
typing a value's first letters, Enter or Space to choose, Escape to close) and with screen readers,
which read it as a list box.

When a `map` block reads its regions from the filter's column, every spelling of a region is one
choice under the region's name: `CA`, `ca` and `California` are listed once as "California" and
choosing it keeps all three, as the map does. A `default` of `CA` opens on "California". Values that
name no region are listed as they are. When maps of several geographies read the column, such as
`uk-nations` and `uk-regions`, a choice keeps every spelling of the region it names in each of them.

With `multiple: true`, the list has a checkbox per value and the reader picks any set of them.
Choosing "All" checks every value too, and unchecking a value from there leaves the others checked.
"All" shows every row, including rows with no value; every value checked without "All" shows only
the rows that hold one of them. The last checked value stays checked, and with a single value,
choosing it from "All" picks that value. `default` may then be a list.

The built page stays static: build runs the dashboard once for "All" and once for each value, for
every combination of segments and with each combination's period presets, the same way a build
with that value as `default` would, so those numbers are exact. Each combination is a full run of
the dashboard, so past 16 combinations build warns with the count (`HM4026`, such as "builds 64
states"), and past 256 it stops with `HM4025`. Both count each filter's choices and name the fixes:
a column with fewer values, or a split page.

A set of two or more values of a multiple select is added up in the browser instead, from
day-grain totals per value that the page carries, the same way a custom range adds up days. Sums,
counts, minimums, maximums, averages and ratios of those come out exactly as SQL over the chosen
values gives them, in every preset and custom range, and charts and tables rank and fold their rows
(`limit`, `other`) over the set. A distinct count adds up across values only when no value it
counts appears under two of them: build checks this once per metric over all of its rows, every
period and the rows with no value included, and when that holds, every preset shows the set's
distinct count exactly (an `other` row and a custom range still cannot). Otherwise, and for
medians and SQL metrics that are not `additive`, a set shows "—" with "Can't add up across
countries. Pick one." (the filter's `label`, or "values"); All, each single value and a `default`
set, which build runs too, still show them. `build --json` and `check --json` list the result for
each multiple select and distinct count in `distinct_sets`. The day-grain totals grow with the values times the groups
each chart shows, and they count toward the page weight warning (`HM5002`), which says when they
are the largest part. A multiple select whose filter reaches a query with no time column, or that
reads numbers in one source and text in another, cannot be added up; it builds every set of values instead (2^n choices with "All", so at most 8 values). The same goes for a column that maps of several geographies read when two of its choices name one region in the same geography, such as `CA` and `California` beside a `world-countries` map, where `CA` is also Canada.

The choice is kept in the page's URL query under the filter's `id` (`?region=West`;
`?region=West&region=East` for a multiple select; `?region=` for "All" when the `default` has a
value, or `?region` when empty text is one of the values, so `?region=` can stand for it). The button states the values the page shows without scripts and in print. A dashboard has
at most one `period` filter (`HM3007`).
