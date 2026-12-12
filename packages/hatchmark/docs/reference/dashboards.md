# Dashboards (dashboards/<name>.yaml)

A dashboard is one page: a title, a period, filters and blocks in reading order. The file name is
the page's name and URL: `dashboards/sales.yaml` builds `dist/sales/index.html`. For a walkthrough,
see [Build a dashboard](../guides/build-a-dashboard.md). `hatchmark schema dashboard` prints the JSON Schema.

## Folders

Dashboards can sit in folders under `dashboards/`. The page's name is its path without `.yaml`:
`dashboards/finance/close.yaml` is the page `finance/close` and builds
`dist/finance/close/index.html`. Use that name wherever a page is named, such as `nav` in
`hatchmark.yaml`, `hatchmark render finance/close` and `hatchmark query --dashboard finance/close`.
Folder names follow the same rule as page names: lowercase letters, digits, `_` and `-`. Folders
starting with `.` are skipped. Reports in folders under `reports/` work the same way, and a
report can't share its path with a dashboard. `api/v1` and `embed/v1` can't hold pages, since
`hatchmark serve` answers those URLs with its [API](api.md) and [embeds](embed.md).

```yaml
title: Global sales
description: Orders from every market, last 12 months against the 12 before.
period:
  asOf: latest_data
  range: last_12_months
  compare: previous_period
filters:
  - type: select
    id: region
    label: Region
    column: region
blocks:
  - type: kpi
    metric: revenue
    sparkline: true
  - type: kpi
    metric: orders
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
    span: 4
```

| Field         | Type   | Required | Description                                                                      |
| ------------- | ------ | -------- | -------------------------------------------------------------------------------- |
| `title`       | string | yes      | The page heading.                                                                |
| `description` | string | no       | A line under the title, and the page's description for search and link previews. |
| `period`      | object | no       | The window every block reads. See [Period](#period).                             |
| `filters`     | list   | no       | Controls readers change. See [Filters](#filters).                                |
| `blocks`      | list   | yes      | One or more blocks, in reading order. See [Blocks](#blocks).                     |

## Period

Every block reads the same window. Without `period`, a dashboard uses
`{ asOf: latest_data, range: last_12_months, compare: previous_period }`. Windows are calendar dates
in the project time zone; [numbers.md](numbers.md#time) has the exact rules.

A page on which no block reads data, such as text-only notes or a report whose every block is left
out, has no as-of date: it builds without a period caption, a "Data through" line or a period
control, and a `period` or period filter on it has no effect (HM4029).

### asOf

- **Type:** `latest_data`, `latest_common_data` or a date `YYYY-MM-DD`
- **Default:** `latest_data`

The last day of the window. `latest_data` is the last date in the data the dashboard reads.
`latest_common_data` is the last date every source has, so every chart ends on the same day. A fixed
date keeps a build the same as the data grows.

### range

- **Type:** a named range or a range object
- **Default:** `last_12_months`

Named ranges: `last_7_days`, `last_30_days`, `last_90_days`, `last_12_months`, `month_to_date`,
`quarter_to_date`, `year_to_date`, `last_complete_month`, `last_complete_quarter`,
`last_complete_year`, `all_time`.

Range objects:

| Object                                   | Window                                         |
| ---------------------------------------- | ---------------------------------------------- |
| `{ last: 30, unit: day }`                | The last N units up to `asOf`.                 |
| `{ to_date: quarter }`                   | From the start of the current unit to `asOf`.  |
| `{ last_complete: month }`               | The last complete unit.                        |
| `{ start: 2026-02-01, end: 2026-11-01 }` | Fixed dates; `start` included, `end` excluded. |

Units are `day`, `week`, `month`, `quarter` and `year`.

### compare

- **Type:** `previous_period`, `previous_year`, `none` or `{ shift: { unit, by } }`
- **Default:** `previous_period`

`previous_period` is the previous calendar unit for calendar ranges (October against September;
to-date ranges compare the same elapsed span), and the same length just before for rolling ranges.
`previous_year` is the same span a year earlier. `{ shift: { unit: week, by: -1 } }` moves the
window by whole units. A `month` or `quarter` shift ends on the same calendar day, a month's last
day on the target month's last day, whatever form the range takes. A first day on a month's end
moves to the target month's last day too, so Feb 28 alone a month back is Jan 31 alone.

## Blocks

| `type`         | Shows                                                      | Docs                                    |
| -------------- | ---------------------------------------------------------- | --------------------------------------- |
| `kpi`          | One metric with its change.                                | [KPI](../components/kpi.md)             |
| `line`, `area` | Metrics over time.                                         | [Line](../components/line.md)           |
| `bar`          | Metrics by category or time bucket.                        | [Bar](../components/bar.md)             |
| `pie`, `donut` | How one total splits into a few parts.                     | [Pie](../components/pie.md)             |
| `bar_list`     | One metric by category, ranked.                            | [Bar list](../components/bar-list.md)   |
| `table`        | Metrics by one to three columns, with a total row.         | [Table](../components/table.md)         |
| `scatter`      | Two metrics per category as points.                        | [Scatter](../components/scatter.md)     |
| `map`          | One metric per region.                                     | [Map](../components/map.md)             |
| `cohort`       | Entities by their first period, with the share kept after. | [Cohort](../components/cohort.md)       |
| `waterfall`    | A balance at the start, the changes, and the end.          | [Waterfall](../components/waterfall.md) |
| `funnel`       | How many reach each step, and the share kept at each.      | [Funnel](../components/funnel.md)       |
| `heatmap`      | One metric or category by two columns, as shaded cells.    | [Heatmap](../components/heatmap.md)     |
| `text`         | Notes with live metric values.                             | [Text](../components/text.md)           |
| `group`        | Blocks in a row or a column inside one grid cell.          | [Group](../components/layout.md)        |

Metric names are metric file names ([metrics.md](metrics.md)). Columns in `by`, `split` and `facet`
are source columns.

### id

- **Type:** lowercase snake_case
- **Default:** `<type>_<index>`

A stable id, so links, caches and `render --block` survive reordering. A `group` takes no `id`.

### title

- **Type:** string

The card title. State the finding ("Revenue reached a record in October"); the subtitle Hatchmark
adds says what is measured.

A title can carry live numbers with the references a text block takes, such as
`title: "US earns {{us_revenue_share}} of revenue"`. The number follows the page's period, filters
and segments, so a finding stays true whichever the reader picks. See
[References in titles](../components/text.md#references-in-titles). A group's title takes none
(HM3007).

### subtitle

- **Type:** `false` or non-empty string
- **Default:** auto-generated subtitle

Overrides the card subtitle under the title. Omit `subtitle` to keep the auto-generated subtitle,
set `subtitle: false` to omit the subtitle line, or pass a string to show custom text. Every block
takes it except `kpi`, `text` and `group`.

### span

- **Type:** 1–12
- **Default:** `3` for `kpi`, `12` for the rest

Width in the 12-column grid. Line, area, bar, pie, donut, scatter, map and waterfall charts, bar
lists, cohort grids, funnels and heatmaps take at least 3 columns. A smaller `span` outside a group gets
HM2024 and is drawn 3 columns wide. Below 1024 px wide, every block takes the full width.

### Heights

`height`:

- **Type:** `compact`, `default` or `tall`
- **Default:** `default`

A preset, not pixels: the theme sets each preset for desktop and phone, so labels and figures stay
legible ([theme.md](../guides/theme.md#block-heights)). Every block takes it except `text`, `bar_list`,
`cohort`, `funnel`, `heatmap` and `group`.

| Block                                     | What `height` sets                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------ |
| `line`, `area`, vertical `bar`, `scatter` | The chart's height. A key above the plot adds to it.                           |
| `pie`, `donut`                            | How large the pie may grow. On phones the card's width caps it.                |
| horizontal `bar`                          | How tall each row may be; the number of bars sets most of the height.          |
| `kpi`                                     | The size of the figure and the sparkline.                                      |
| `table`                                   | The rows shown before the table [scrolls](../components/table.md#long-tables). |

Cards side by side end level: on wide screens, the charts in one grid row are drawn at the tallest
preset among them, and a KPI strip at the tallest preset of its KPIs (HM2028). A group is as tall as
its row. Tables keep their own height. On phones, cards stack and keep their own preset.

A pixel value is an error that lists the presets. `height` on a `text`, `bar_list`, `cohort`,
`funnel` or `heatmap` block is an error with a fix that removes it, and on a table with `overflow: page` it is HM2031.

### Series, facets and targets

- `groups` (`line`, `area`, `bar`): related series share one hue. See
  [Series groups](../components/groups.md).
- `facet` (`line`, `area`, `bar`): one small chart per value of a column. See
  [Small multiples](../components/facet.md).
- `target` (`kpi`, `line`, `area`, `bar`): one of the metric's [targets](metrics.md#targets); with
  several metrics, the first that defines it. See [KPI](../components/kpi.md#targets),
  [line and area](../components/line.md#targets) and [bar](../components/bar.md#targets).

## Filters

`filters` declares controls in the page header. There are four types, and a dashboard has at most
one `period`, one `grain` and one `segment` filter (HM3007).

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

Every filter takes:

| Field   | Type       | Description                                                                 |
| ------- | ---------- | --------------------------------------------------------------------------- |
| `type`  | string     | `select`, `period`, `grain` or `segment`.                                   |
| `id`    | snake_case | The filter's query parameter in the page URL. `theme` is reserved (HM2050). |
| `label` | string     | The control's name. Defaults to the column name for `select`.               |

The reader's choice is kept in the URL under the filter's `id`, so a reload or a shared link opens
the same view, and links between a project's pages carry it to pages with the same filter
([build.md](build.md#output)). A filter at its default is left out of the URL.

### Select filter

Keeps the rows whose `column` equals the chosen value, in every block whose sources have the column.
A block whose sources don't have the column stays as it is, and says so under its title: "Not
filtered by Region", with the filter's label. On a report, the filter's control sits only above the
blocks it reaches, so blocks carry no such note.

| Field      | Type                             | Default                       | Description                            |
| ---------- | -------------------------------- | ----------------------------- | -------------------------------------- |
| `column`   | column                           | required                      | The column to filter on.               |
| `options`  | 1–64 values                      | every value, with "All" first | The values the reader picks from.      |
| `multiple` | boolean                          | `false`                       | Let the reader pick any set of values. |
| `default`  | value, or a list with `multiple` | the first option, else All    | The value the page shows first.        |

- When up to seven choices fit on one line of a phone screen, a single select is a row of buttons,
  one per choice, and one click switches the page. The arrow keys move between the buttons, and screen
  readers announce them as a group of radio buttons.
- Otherwise it's a button that names the filter and what the page shows, "Region West" or "Region
  All", and opens a list. Lists of 9 values or more have a search field. The list works with the
  keyboard and screen readers.
- Without `options`, the choices are "All" and every value of the column across those sources:
  numbers ascending, text in the project locale's order. Rows with a null or empty value show under
  "All" only. A DECIMAL value that a number can't hold exactly, such as 1.000000000000000001, is
  its own choice, written with every digit of the column's scale. Build warns about a `default`
  that no row holds (HM4099).
- On a text column (VARCHAR, ENUM, UUID), a `default` or an option is compared as text. Quote a
  number that YAML reads other than written, such as `"1.0"` or `"1e3"`, and on an integer or
  DECIMAL column one with more digits than a number keeps, such as `"1.000000000000000001"`.
  Unquoted, build stops (HM4098); an option on a text column only warns and keeps the value YAML
  reads. A value an integer or DECIMAL column can't hold exactly, such as `"2.55"` on
  `DECIMAL(4,1)`, matches no row.
- With `options`, the choices are exactly those values, in that order, with no "All": every view is
  filtered to one of them. Use it when adding the values together means nothing, such as a scenario
  column (Budget, Forecast, Actual), a currency, or overlapping groups. Write each option as the
  column holds it; build warns about one that no row holds (HM4028). A blank option, a repeated one
  and an empty `default: []` are refused (HM3007).
- When a `map` reads its regions from the column, every spelling of a region is one choice:
  `CA`, `ca` and `California` are listed once as "California" and choosing it keeps all three.
  In `options`, list each region once: `[CA, California]` is refused (HM3007).
- URL: `?region=West`, or `?region=West&region=East` with `multiple`. `?region=` means "All" when
  the default has a value and the filter has no `options`.

Build runs the dashboard once for "All" (unless the filter has `options`) and once for each value, so
every single-value number is exact. See [Build runs and page size](#build-runs-and-page-size).

### Multiple values

With `multiple: true`, each value has a checkbox. "All" shows every row, including rows with no
value. Checking values without "All" shows only the rows that hold one of them.

A set of two or more values is added up in the browser from day-level totals per value. Sums,
counts, minimums, maximums, averages and ratios come out exactly as SQL over those values. A
distinct count adds up only when no counted entity appears under two values; build checks this for
each metric, and `build --json` and `check --json` list the result in `distinct_sets`. Otherwise, and
for medians and SQL metrics that are not `additive`, a set shows "—" with a note such as "Can't add
up across countries. Pick one.", named after the filter's `label`.

Build computes every set instead (at most 8 values) when the filter reaches a query with no time
column, when the column holds numbers in one source and text in another, or when two of its values
name the same region on a map, such as `CA` beside a `world-countries` map, where it is also Canada.

### Period filter

A date control with presets, and a calendar for any range.

| Field     | Type                  | Default  | Description                                              |
| --------- | --------------------- | -------- | -------------------------------------------------------- |
| `options` | 1–12 [ranges](#range) | required | The presets. Each is listed once, whatever its spelling. |
| `default` | one of `options`      | required | Shown first; it replaces `period.range`.                 |
| `custom`  | boolean               | `true`   | Also offer a calendar for any start and end day.         |

Presets are computed exactly at build time. Custom ranges are added up in the browser from
day-level totals in the page. Metrics that can't be added up from days (`count_distinct`, `median`,
SQL metrics that are not `additive`) show "—" on a custom range, and so does an additive SQL metric
that isn't 0 over no rows, such as `coalesce(sum(amount), 99)` (HM4041). Set `custom: false` to
embed only the presets.

URL: `?period=last_7_days`, or `?period=2026-03-01..2026-05-15` with the last day included.

### Grain filter

One control that switches the grain of every `line`, `area` and `bar` block whose `grains` list the
chosen grain; the others keep theirs.

| Field     | Type             | Description                   |
| --------- | ---------------- | ----------------------------- |
| `options` | 2–6 grains       | The grains to switch between. |
| `default` | one of `options` | The grain shown first.        |

An option no block lists switches nothing (HM2025). URL: `?grain=week`.

### Segment filter

One toggle per segment. A segment is a named row filter in `segments/<name>.yaml`, with a `label`
and a list of `filters`. Segments that are on combine with AND and apply to every block before
anything else is computed.

| Field      | Type               | Default  | Description                          |
| ---------- | ------------------ | -------- | ------------------------------------ |
| `segments` | 1–4 segment names  | required | The toggles, each listed once.       |
| `default`  | some of `segments` | none     | The segments on when the page opens. |

Segments may use `in_table` and `not_in_table`, with the same key rules as metrics (HM2029). URL:
`?segments=paid_marketing,americas`, or `?segments=` for none when the default has some on.

### Picking a category

A reader can pick a category in a block to filter the rest of the page to it: a bar of a `bar` with
`by`, a slice of a `pie` or `donut`, a row of a `bar_list` or of a `table` with one `by` column,
or a region of a `map`. Nothing needs to be set: a block offers a pick when another block on the
page reads its column and the page shows at most 64 of its values, so a map of every county offers
none.

- Every other block whose sources have the column shows only the rows that hold the picked value,
  as a `select` filter on the column would. Blocks that group by the column keep every category
  and mark the picked one. Blocks whose sources don't have the column stay as they are, with no
  note.
- A column that a `select` filter of the dashboard already filters is picked with that filter.
  On a map, a pick keeps every spelling of the region, as a `select` filter does.
- One category is picked at a time. Picking another replaces it; picking it again, or the clear
  button in the header, removes it. Header filters, presets and zoomed charts keep their state.
  When a header choice leaves the picked value with no rows, the pick is removed and the page
  says so.
- Bars and slices are picked with a click or a tap, or with the arrow keys and Enter on a focused
  chart; table and list rows are buttons; on a map, the arrow keys move between regions and Enter
  picks. On a phone, the clear button stays at the bottom of the screen.
- URL: `?channel=Social`, under the column's name, with a suffix when a filter already uses that
  id (`?region_2=West`).

Build runs the dashboard once per value the blocks show, in every combination of the header
filters and with each one's presets and day-level totals, so a pick shows exact numbers. The page
keeps for a pick only the blocks it changes. Values a block shows only once another category is
picked are built too while the page has room; past that, their rows show without a pick. A
`multiple` select's set of several values offers no pick.

### Build runs and page size

The built page stays static, so build computes what each choice needs:

- one run per combination of segments (at most 16), with each combination's period presets and
  day-level totals;
- within each, one run for "All" and one per value of each `select` filter (one per option with
  `options`);
- within each, one run per value a reader can pick in a block. When no block a pick changes reads a
  `select` filter, the pick is run once for that filter's choices and shared by all of them.

Past 16 combinations, build warns with the count (HM4026); past 256 it stops (HM4025). Both name the
fixes: a column with fewer values, or a split page. The page carries one combination's data whole
and, for every other one, only what differs from it, so a block no filter changes is written once.
Picks stay within 256 states and the page
budget: columns with the most states are left out first, each named with HM4027 and its arithmetic,
such as "43 values × 12 combinations of the other filters would need 516 more states". Values that
only show once another value is picked come last, and past 256 states HM4027 counts the picks left
out, such as `leaves out 62 picks of "country"`. Show fewer
values in those blocks (`limit`), drop a header filter, or move blocks to another dashboard. Above
3 MB, build warns (HM5002) and names what weighs the most.

## Checks

| Code   | When                                                                                   |
| ------ | -------------------------------------------------------------------------------------- |
| HM2013 | A segment's columns are in only some of a block's sources.                             |
| HM2021 | A segment filter names an unknown segment.                                             |
| HM2024 | A chart's `span` is under 3; it is drawn 3 columns wide.                               |
| HM2025 | A grain filter option that no block lists.                                             |
| HM2028 | A card is set lower than the tallest `height` in its row, so it is drawn taller.       |
| HM2029 | A segment's key columns don't match in type.                                           |
| HM2030 | A segment or `select` filter uses a column none of the dashboard's sources have.       |
| HM2031 | `height` on a table with `overflow: page`.                                             |
| HM2050 | A filter uses the reserved id `theme`.                                                 |
| HM3007 | A second `period`, `grain` or `segment` filter, a repeated option, or a bad `default`. |
| HM4023 | A segment uses a `lookup` key table, which isn't evaluated yet; the block is left out. |
| HM4025 | More than 256 filter combinations; build stops.                                        |
| HM4026 | More than 16 filter combinations.                                                      |
| HM4028 | A select option that no row of the column holds.                                       |
| HM4029 | A `period` or period filter on a page on which no block reads data.                    |
| HM4041 | A metric can't be added up over a custom range.                                        |
| HM4098 | A number default or option that YAML reads other than written.                         |
| HM4099 | A select default that no row of the column holds.                                      |
| HM5002 | The page is over 3 MB.                                                                 |

`hatchmark explain <code>` explains a check and how to fix it.
