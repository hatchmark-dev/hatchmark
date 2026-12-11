# Changelog

All notable changes to the published packages: `hatchmark`, `@hatchmark/render`,
`@hatchmark/elements` and `@hatchmark/react`. They share one version.

## 0.2.1

- **Split pages draw as their data arrives.** A page built with `hatchmark build --split` shows a
  placeholder card for every block, at its final size and with its title, before any script runs,
  and draws each block as soon as its data loads instead of waiting for the whole page. Filters,
  periods and picks work once every part has loaded; a link that opens the page with a filter or
  period keeps the placeholders until then, so no block shows numbers for the wrong view. If the
  page's chart engine fails to load, a note asks the reader to reload.

## 0.2.0

Numbers that are right and fast on a real team's data: large tables build and load quickly, readers
can search and page through tables, formula metrics compute, and Stripe is a native source.

### Added

- **Table search and pages.** `search: true` adds a search box that keeps the rows whose group values
  contain the text, ignoring case and accents. `rowsPerPage` (5–100) shows that many rows at a time
  with Previous and Next. Sorting covers every row, and subtotals repeat at the top of a page when a
  group continues onto it. HM2075 warns when `rowsPerPage` can never fill a second page.
- **Formula metrics.** `type: formula` metrics now build. They combine other metrics with `+`, `-`,
  `*`, `/`, `abs`, `min`, `max` and `coalesce` after aggregation, so totals, subtotals and Other
  rows combine their operands' totals. Sums of integer and decimal measures stay exact and round once,
  as SQL does; division by zero and null operands give null.
- **Stripe source.** `type: stripe` syncs a Stripe account into a local DuckDB copy with a restricted
  read-only key and reads customers, subscriptions, invoices, charges, refunds, balance transactions,
  and derived MRR tables (`mrr_daily`, `mrr_movements`). Define MRR, churn and net revenue once in
  YAML. Later syncs read only what changed through the Events API. See
  [Use Stripe data](packages/hatchmark/docs/guides/stripe.md).
- **KPI answers with `build --split`.** The build also writes `answers.json`, one answer per KPI for
  every preset period, single-select value and segment the page offers.

### Performance

- Tables with a `limit` over many groups assemble in linear time: a page with three limited tables
  over 160,000 groups went from 103 s to 3.1 s, and a build at 40,000 groups from 122 s to 10.5 s.
- Long tables fit their key columns in one layout pass. On a page with a 1,010-row table, the median
  first paint went from 1.8 s to 0.2 s.
- `hatchmark check` checks a project once per build instead of once per page run, and runs only a
  page's map blocks for its map checks.
- `hatchmark mcp` keeps the project it loaded until a file or variable it read changes, and connects
  to a database source only when a tool reads it.

### Fixed

- `hatchmark query` and `query_metric` answer on projects with `nav`.
- A dashboard query in `hatchmark mcp` opens only the sources of the segments it applies.
- `hatchmark dev` ends a pushed PostgreSQL transaction when each rebuild finishes, so a long session
  no longer holds back `VACUUM`.
- SQLite sources are copied consistently while another process writes to the database.
- Object storage copies judge whether a file has settled on the store's clock, so a local clock that
  runs ahead no longer serves a stale copy. Existing copies are downloaded once more.
- SQL Server queries accept a leading `;WITH`, a trailing `OPTION (...)` clause and a CTE named
  `hm_q`.
- In time zones where a day starts twice (a fall-back at midnight), a date bound starts at the first
  instant of its local date, matching day charts.
- Integer and decimal ratios sum their table Other rows exactly past 2^53.

## 0.1.1

- Snowflake source over the SQL REST API with key-pair authentication and `read: window` column
  projection.
- Block `subtitle`: `false` hides the generated subtitle, text replaces it.
- Print and PDF headers no longer end with a stray separator after the date.
- Crossfilter picks on blocks with several sources, and PostgreSQL window copies project only the
  columns they read.

## 0.1.0

First public release: the `hatchmark` CLI and engine, `@hatchmark/elements` web components,
`@hatchmark/react` bindings, and the `ghcr.io/hatchmark-dev/hatchmark` container image.
