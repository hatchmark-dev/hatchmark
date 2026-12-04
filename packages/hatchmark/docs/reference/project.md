# Project file (hatchmark.yaml)

`hatchmark.yaml` sits at the project root and holds the settings and the data sources. Every field
except `$schema` and those marked optional is required, so a reader sees what will happen without
knowing defaults; `hatchmark check` reports a missing field with a fix that adds the default. Print
the full JSON Schema with `hatchmark schema project`.

```yaml
# yaml-language-server: $schema=./node_modules/hatchmark/schema/project.schema.json
version: 1
name: Global Sales
dataDir: data
metricsDir: metrics
dashboardsDir: dashboards
outDir: dist
locale: en-US
currency: USD
timezone: America/New_York
anchors:
  week: sunday
telemetry: true
sources:
  orders:
    type: csv
    path: data/orders.csv
```

| Field           | Meaning                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------ |
| `version`       | Spec format version. Always `1`.                                                           |
| `name`          | Optional. Shown above each page title; without it, pages lead with their own title.        |
| `dataDir`       | Where data files live by convention (`data`). Source paths still name the full path.       |
| `metricsDir`    | Directory of `<name>.yaml` metric files. See [metrics.md](metrics.md).                     |
| `dashboardsDir` | Directory of `<name>.yaml` dashboard files. See [dashboards.md](dashboards.md).            |
| `outDir`        | Where `hatchmark build` writes the site. See [build.md](build.md).                         |
| `locale`        | BCP 47 tag for numbers and dates, such as `en-US` or `de-DE`. See [Locale](#locale).       |
| `currency`      | Optional. ISO 4217 code for currency metrics that set none. Default `USD`.                 |
| `timezone`      | IANA time zone for date buckets. See [Time zone](#time-zone).                              |
| `anchors`       | Optional. `week`: any weekday (default `monday`); `quarter`, `year`: `MM-DD` starts.       |
| `palette`       | Optional. Colour palette, default `bluebell`. See [theme.md](../guides/theme.md#palettes). |
| `brand`         | Optional. `logo`: an SVG file shown before the project name in the page header.            |
| `nav`           | Optional. Page order, groups and names. See [Navigation](#navigation).                     |
| `telemetry`     | `false` turns usage data off for everyone here. See [telemetry.md](telemetry.md).          |
| `sources`       | Tables by name. Metrics refer to these names in their `table` field.                       |
| `query`         | Optional. Columns metric queries may use. See [Metric queries](#metric-queries).           |

Icon files next to hatchmark.yaml (`favicon.svg`, `favicon.png`, `favicon.ico` and
`apple-touch-icon.png`) become every page's browser icon with no setting; see
[theme.md](../guides/theme.md#favicon).

## Navigation

When a project has more than one page, every page links to all the others. From a 1256 px wide
window they sit in a sidebar beside the page, under the project name; on narrower screens and
phones, a bar at the top holds the project name and a menu button that drops the list down.
Without `name`, neither shows a project name. Without `nav`, the list holds every dashboard and
then every report, under a Reports heading when there are both, each by its `title`, in file-name
order. The site root opens the first page it lists.

To jump to a page, press Cmd+K (Ctrl+K on Windows and Linux) anywhere outside a text field, or
use Find a page in the sidebar or the search button in the top bar on phones and tablets. Type part of a page's name
or its group, then pick it with the arrow keys and Enter, or tap it.

Set `nav` when the default order no longer helps, such as for a team with ten or more dashboards:

```yaml
nav:
  - sales
  - page: explorer
    label: Explore
  - group: Finance
    pages:
      - revenue
      - refunds
      - 2026-10
```

- An entry is a page name (the file name without `.yaml` or `.md`), or `page` with an optional
  `label` to show instead of its title in the navigation.
- `group` puts its `pages` under a heading. Pages without a group come first; one after a group is
  an error (`HM2064`), because it would read as part of that group.
- A page `nav` leaves out still appears, under a last group called Other when `nav` has groups or at
  the end when it doesn't, and `check` warns about it (`HM2065`).
- A name that is no page is an error (`HM2062`), and so is a page listed twice (`HM2063`).

## Locale

`locale` sets how numbers, dates and times look on every page of the project. It is fixed per
project: every viewer sees the same formatting, whatever their browser's language, so a dashboard
for a German team reads `1.234,5` for everyone, and a screenshot or a link looks the same to
everyone who opens it.

What the locale formats:

- Numbers: decimal and thousands separators, percent spacing (`12,5 %` in de-DE and fr-FR), the
  minus sign, and compact units such as K, Mio., k, mil, 万 or 천. A compact value is rounded only
  when it shows a unit; see [metrics.md](metrics.md).
- Currency: the symbol's position and spacing (`92,51 $` in de-DE, `US$92.51` in en-GB). The
  currency itself comes from `currency` or the metric's format, and amounts are never converted.
- Dates and times: month names, date ranges (`25.–31. Okt. 2026` in de-DE), axis labels, tooltips,
  "Data through" and partial-period labels, and 12- or 24-hour times.
- The date range picker: its calendar's month and weekday names and the numeric dates in its
  custom-range fields.
- The order of text in a table sorted by a column, both when the page is built and when a viewer
  clicks a header.

What it doesn't change:

- The interface text stays English: labels such as Total, Other, "Showing 9 of 21 rows", the
  partial-period notes and the picker's presets.
- The first day of the week comes from `anchors.week`, not from the locale. `hatchmark init` writes
  the one that fits the locale it writes (`sunday` for en-US); change it to suit your team.
- Dates are bucketed in `timezone`, and amounts are in `currency` or the metric's own currency.
- Dates use the Gregorian calendar, even for a locale whose default calendar is another one: a
  `th-TH` project shows 2026, not 2569.
- A table's CSV download uses the same syntax in every locale: comma-separated, with `.` as the
  decimal point and full-precision values, so other tools read it as numbers. Its rows follow the
  order the table shows. A spreadsheet app set to a locale that uses `;` as its list separator, such
  as German Excel, may put each row in one column when you double-click the file; open it through
  the app's text or CSV import and choose comma as the delimiter.

## Time zone

Use `UTC` or an IANA Area/Location name such as `America/New_York`. Aliases such as
`US/Eastern`, `Etc/UTC` and `utc` work the same as the zones they name.

Unknown names, abbreviations such as `EST`, POSIX names such as `CST6CDT`, and fixed offsets such as
`+05:45` or `Etc/GMT+5` are invalid (HM3005). When Hatchmark knows a replacement, the error suggests
it: for example, `America/Chicago` for `CST6CDT`. The same rules apply to a
[source's `timezone`](sources.md#files).

## Sources

`sources` names the tables metrics read, by lowercase snake_case name such as `orders`. Each is a file,
a DuckDB or SQLite table, files in cloud storage, or a database table or query;
[sources.md](sources.md) describes every type and option.

## Metric queries

A metric query asks for metric values directly, by name, through the same plan, executor and
formatting as a dashboard block. It can group, filter or sort only by the columns the project
already shows: columns a dashboard block groups, splits, facets, maps or colours by, and columns
a dashboard select, a segment or a metric filters on. So a column such as an email address stays
out of answers unless the project opens it. `query.columns` opens more, per source:

```yaml
query:
  columns:
    orders: [country, plan]
    signups: all
```

`all` opens every column of the source. A key that is not a source in `sources` is an error,
`HM3007`. A query that groups, filters or sorts by any other column gets `HM2052`, whose `expected`
list names the columns it can use. Dashboards are not affected.

## Starting from `init --template minimal`

`hatchmark init --template minimal` writes `hatchmark.yaml` with `sources: {}` and empty
`data/`, `metrics/` and `dashboards/` directories. To get to a first page:

1. Put the data file under `data/`, for example `data/orders.csv`.
2. Add it to `sources` in `hatchmark.yaml`: `orders: { type: csv, path: data/orders.csv }`.
3. Write one metric per file under `metrics/`, such as `metrics/revenue.yaml`. See
   [metrics.md](metrics.md).
4. Write a dashboard under `dashboards/`, such as `dashboards/sales.yaml`. See
   [dashboards.md](dashboards.md).
5. Run `hatchmark check --json` and fix every error, then `hatchmark build`.

`hatchmark init` without `--template minimal` writes a complete sample project (US orders data,
metrics and a dashboard) to copy from instead.
