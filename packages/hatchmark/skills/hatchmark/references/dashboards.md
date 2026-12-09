# Dashboards

Full reference: `hatchmark docs dashboards`. Schema: `hatchmark schema dashboard`.

- One file per page, `dashboards/<name>.yaml`. The file name is the page's name and URL.
- A dashboard has a `title`, an optional `description`, `period`, `filters`, and `blocks` in
  reading order.
- `period` sets one window for every block: `asOf`, `range` (such as `last_12_months`) and
  `compare` (`previous_period`, `previous_year` or `none`).
- Blocks lay out on a 12-column grid with `span`. Block types include `kpi`, `line`, `area`,
  `bar`, `table`, `scatter` and `map`; each has its own page, such as `hatchmark docs kpi` or
  `hatchmark docs table`.
- Blocks name metrics by file name; `by` and `split` name source columns.
- A table with many rows: `limit` with `other: true` keeps the top rows and folds the rest into
  one row; `rowsPerPage: 25` splits the rows into pages and `search: true` adds a search box over
  the group values. The total row always covers every row. See `hatchmark docs table#long-tables`.
- A block `title` states the finding; Hatchmark adds a subtitle that says what is measured.
- Match the headline to the question. A KPI computes its metric over the page's whole range, so
  under `last_12_months` a sum is a 12-month total and an average is the 12-month average. A chart's
  buckets can start before the range: a weekly chart starts on the week that holds its first day
  unless the block sets `edges: clip`. When the user asks about the latest week or month, give
  that page `range: { last_complete: week }` (or `month`) with `compare: previous_period`, so the
  KPIs read "last complete week against the week before", and put the long trend on its own page.
  When the page keeps a long window, say so in the KPI `title`, such as "Revenue, last 12 months".

```yaml
title: Sales overview
period:
  asOf: latest_data
  range: last_12_months
  compare: previous_period
blocks:
  - type: kpi
    metric: revenue
  - type: line
    title: Revenue by week
    metrics: [revenue]
    grain: week
  - type: table
    title: Revenue by region
    by: [region]
    metrics: [revenue, orders]
```

`hatchmark explain --dashboard <name> --block <id>` prints the SQL of one block, and
`hatchmark check --sql --json` the SQL of every block. `hatchmark dev` shows the page while you
edit.

Sections worth reading: `hatchmark docs dashboards#blocks`, `hatchmark docs dashboards#filters`,
`hatchmark docs dashboards#period`.
