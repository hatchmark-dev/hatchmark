# How Hatchmark works

A Hatchmark project is a folder of YAML files. The CLI checks them, runs the queries and writes
dashboards as static HTML pages.

## The files

| File                     | Holds                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `hatchmark.yaml`         | Settings and data sources ([project.md](../reference/project.md), [sources.md](../reference/sources.md)). |
| `metrics/<name>.yaml`    | One number, defined once ([metrics.md](../reference/metrics.md)).                                         |
| `dashboards/<name>.yaml` | One page: its period, blocks and filters ([dashboards.md](../reference/dashboards.md)).                   |
| `segments/<name>.yaml`   | A named row filter ([dashboards.md](../reference/dashboards.md#segment-filter)).                          |
| `reports/<name>.md`      | A written report, printed as a PDF ([reports.md](../guides/reports.md)).                                  |

The flow is always the same: write the files, `hatchmark check` them, `hatchmark build` the pages.

## Sources

A source is a CSV, Parquet, JSON, DuckDB or SQLite file, a file in cloud storage, a table in
PostgreSQL, MySQL, SQL Server, BigQuery or Snowflake, the result of a HogQL query in PostHog, or a
table synced from a Stripe account. `hatchmark data describe <source>` shows its columns.

## Metrics

A metric is defined once and used everywhere. A dashboard names `revenue`; it never repeats the SQL.
So the same number shows the same value on every page, in every filter and in every total.
Ratios and distinct counts are recomputed for each group, never added up. [Numbers](../reference/numbers.md)
has the exact rules.

## Dashboards and blocks

A dashboard lists blocks in reading order on a 12-column grid: KPIs, charts, tables, maps and text.
Every block reads the dashboard's period, so the page covers one window of time. Filters let a
reader change the period, the grain or the rows without a server: the page carries the numbers
every choice needs.

## Check, build, serve

- `hatchmark check` validates every file, its references and the data columns. Each problem has a
  code and a fix ([Diagnostics](../reference/diagnostics.md)).
- `hatchmark build` writes one folder of static HTML per dashboard ([Build](../reference/build.md)). The pages
  hold the numbers they show, so publish them only where their readers may see that data.
- `hatchmark dev` previews while you edit, and `hatchmark serve` rebuilds on a schedule in
  production ([Production](../guides/production.md)).

## Built for agents

Every command runs without prompts and prints JSON when an agent runs it. `hatchmark init` installs
an agent skill and an MCP server, and `hatchmark docs` prints these pages for the installed version.
See [Set up with an agent](agent-setup.md).
