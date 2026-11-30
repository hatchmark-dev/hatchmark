# Command line

`hatchmark <command> [options]`. Every command runs without prompts, so scripts and AI agents can
run it the same way a person does. The one exception is [suggest](#suggest) run by a person in a
terminal, which asks for what is missing and asks before it sends anything; run by an agent or a
script it never asks. `hatchmark <command> --help` shows a command's options and one
example. `hatchmark docs` lists every docs page; the files a project holds are described in
[project.md](project.md), [metrics.md](metrics.md) and [dashboards.md](dashboards.md).

| Command                                   | What it does                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `init [dir]`                              | Creates a project: `hatchmark.yaml` with every setting written out, sample US orders data, four metrics, a dashboard, a Hatchmark block in `AGENTS.md`, the agent skill, the `hatchmark` MCP server in `.mcp.json` and `.codex/config.toml`, and a `compose.yaml` for production (see [init](#init)).                                                                                                                          |
| `check [paths...]`                        | Checks YAML syntax, spec shape, and references between files and to data columns. Paths are relative to `--cwd`. `hatchmark.yaml` is always checked first, whatever the paths. `--sql` also prints every block's SQL.                                                                                                                                                                                                          |
| `data describe <source>`                  | Prints a source's columns with their type, null and distinct counts, the min and max of time and number columns, the row count and the first rows. See [data](#data).                                                                                                                                                                                                                                                          |
| `data query "<sql>"`                      | Runs one read-only SELECT over the project's sources and prints at most `--limit` rows (default 100). See [data](#data).                                                                                                                                                                                                                                                                                                       |
| `build [--out <dir>] [--no-cache]`        | Checks the project, runs every dashboard's queries (reusing unchanged results from `.hatchmark/cache/`) and writes static HTML pages to `outDir`. See [build.md](build.md).                                                                                                                                                                                                                                                    |
| `serve [--every <d> \| --at <HH:MM>]`     | Rebuilds every dashboard on a schedule and serves the last good build over HTTP, with health checks, run history and a late-data webhook. See [serve](#serve) and [production.md](production.md).                                                                                                                                                                                                                              |
| `render <dashboard>`                      | Renders a dashboard, or one block with `--block <id>`, to a PNG exactly as a browser shows the built page, at `--width`, `--scale` and `--theme`, with `--filter <id>=<value>`. With `--out <file>.pdf` it prints the whole dashboard as a PDF report on `--paper letter\|a4`, optionally `--landscape`, and `--page-pngs` saves each page as a PNG; a report from `reports/` prints the same way. See [render.md](render.md). |
| `dev [--port <n>] [--host <h>] [--open]`  | Serves every dashboard locally at the URLs `build` writes and updates the page on every save: changed cards swap in place, structural changes reload, errors show over the page. See [dev](#dev).                                                                                                                                                                                                                              |
| `docs [topic[#section]]`                  | Prints the docs bundled with the installed version: the topic list, one page, or one section. `--search "<words>"` finds sections. See [docs](#docs).                                                                                                                                                                                                                                                                          |
| `schema [project\|metric\|dashboard]`     | Prints the JSON Schema for a file kind, or all three keyed by kind.                                                                                                                                                                                                                                                                                                                                                            |
| `explain <code>`                          | Explains a diagnostic code such as `HM2003` and how to fix it.                                                                                                                                                                                                                                                                                                                                                                 |
| `explain <metric>`                        | Prints the SQL that build runs for a metric. See [Printing the SQL](#printing-the-sql).                                                                                                                                                                                                                                                                                                                                        |
| `explain --dashboard <name> --block <id>` | Prints the SQL of one block. See [Printing the SQL](#printing-the-sql).                                                                                                                                                                                                                                                                                                                                                        |
| `query <metric>...`                       | Answers a question about metrics with the numbers a dashboard would show: a value with its comparison, a series with `--grain`, or groups with `--by`, each with its formatted text. See [query](#query).                                                                                                                                                                                                                      |
| `mcp`                                     | Serves the project's metrics to an AI agent over MCP on stdin and stdout, read-only: lists and describes metrics and dashboards, and answers questions as `query` does. See [mcp](#mcp).                                                                                                                                                                                                                                       |
| `skills install`                          | Installs or refreshes the Hatchmark agent skill for Claude Code and Codex and, at project scope, adds the `hatchmark` MCP server to their project config. See [skills](#skills).                                                                                                                                                                                                                                               |
| `skills status`                           | Shows each agent skill directory, project and user, and the version of the Hatchmark skill in it. See [skills](#skills).                                                                                                                                                                                                                                                                                                       |
| `test [metric\|source ...]`               | Runs the tests pinned in metric files and the row-count tests of sources against the data. Exits 1 when one fails. See [test](#test).                                                                                                                                                                                                                                                                                          |
| `telemetry [status\|enable\|disable]`     | Shows whether anonymous usage data is sent and which switch turned it off, or turns it on or off on this machine. See [telemetry.md](telemetry.md).                                                                                                                                                                                                                                                                            |
| `version`                                 | Prints the Hatchmark and Node.js versions.                                                                                                                                                                                                                                                                                                                                                                                     |
| `doctor`                                  | Checks that this machine can run Hatchmark: Node.js, bundled docs and schemas, project config, whether an installed agent skill matches this version, the project's Hatchmark MCP configuration, the proxy settings, and which identity each ambient-credential source uses.                                                                                                                                                   |
| `suggest`                                 | Suggests a feature to the Hatchmark team. Prints exactly what it will send and sends only after a person confirms or `--yes` is passed. See [suggest](#suggest).                                                                                                                                                                                                                                                               |

## Output

A command prints human text when stdout is a terminal. It prints one line of JSON on stdout when
stdout is not a terminal, when an AI coding agent runs it (detected with `@vercel/detect-agent`),
or when you pass `--json`. `--format human|json` picks the format explicitly and wins over both. Any other `--format` value is a usage error (exit 2), even with `--json`.
Logs go to stderr, so stdout always holds exactly one result.

The mode applies to every result, help and command-line errors included: `--help` in JSON mode
prints the command's usage, options and example as JSON. Every JSON result has `format_version: "1"`. Check results and every error, usage errors
included, use the diagnostic report described in [diagnostics.md](diagnostics.md).

Colour is on in a terminal unless you pass `--no-color` or set `NO_COLOR`.

## Printing the SQL

`hatchmark explain <metric>` prints the SQL that build runs for one metric. It reads the metric by month
over `last_12_months` as of `latest_data`. The metric's own filters and segments apply, and no
dashboard filters do. A metric without a time column is read once over all rows.

`hatchmark explain --dashboard <name> --block <id>` prints the queries of one block instead.
`hatchmark check --sql` prints the queries of every block. In both cases each filter is at its
default. A grain switch prints one query per grain. A comparison window that doesn't exist, such as
`all_time`, is left out, the same way build skips it.

`explain` also says whether the next build would reuse each query's result from the
[build cache](build.md#build-cache): human output ends with one `-- build cache` line per query
(`hit`, `stale` and what changed, `miss`, or `off` for raw SQL metrics), and JSON gives each query a `cache` object with
`status`, `stored_at`, `changed`, `changed_files` and the `data` files with their SHA-256. Explain
only reads the cache, never writes it.

The printed SQL is the text the DuckDB executor runs. The same core function builds it with the
same values. Human output inlines each value as a SQL literal of the type it is bound as.
Strings are VARCHAR and booleans are BOOLEAN. Whole numbers are INTEGER or BIGINT. Other numbers are
DOUBLE, such as `CAST(0.1 AS DOUBLE)`, so a comparison with a FLOAT column gives the same rows.
Quoted identifiers, string literals and comments are left as they are. JSON output keeps the
`$hm_pN` parameters and gives their values:

```json
{
  "format_version": "1",
  "metric": "revenue",
  "as_of": "2026-10-31",
  "queries": [
    {
      "id": "q_…",
      "source": "orders",
      "sql": "SELECT …",
      "params": { "hm_p1": "…" }
    }
  ],
  "diagnostics": []
}
```

`--dashboard` and `--block` output has `dashboard` and `block` in place of `metric`. `check --json --sql`
adds `sql: [{ dashboard, block, queries }]` to the diagnostic report. `check --json` and `build --json`
both add `distinct_sets: [{ dashboard, filter, metric, adds_up }]` for each multiple select and each
distinct count it filters: `adds_up` is true when no counted value appears under two of the
filter's values, so a set of values shows the exact distinct count (see dashboards.md). Nothing runs when check finds
an error. With paths, an error in a file outside them that keeps a dashboard from building is one
HM2015 error on that dashboard. A block the planner leaves out, such as a metric with segments
(HM4023), has no queries, and its warning is in `diagnostics`. `"__hm_source_<name>"` is a temporary table that holds the source's rows, in file order.
`"__hm_ord"` numbers those rows, so floating-point sums always add the values in the same order.

## Global options

| Option                   | Meaning                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| `--json`                 | Print one line of JSON.                                                                        |
| `--format <human\|json>` | Choose the output format.                                                                      |
| `--cwd <dir>`            | Run as if started in `<dir>`.                                                                  |
| `--quiet`                | Print nothing on success in human mode.                                                        |
| `--no-color`             | Disable colour.                                                                                |
| `--yes`, `-y`            | Sends without asking in `suggest`, the only command that ever asks; accepted by every command. |
| `--help`, `-h`           | Show help for the command.                                                                     |

## Exit codes

| Code | Meaning                                                                                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success. Warnings are allowed unless you pass `check --strict`.                                                                                             |
| 1    | Errors in your files (`check` or `build` found at least one error).                                                                                         |
| 2    | Usage or configuration error: unknown command or option, missing argument, no `hatchmark.yaml` or errors in it, or `init` or `build` would overwrite files. |
| 3    | Environment problem, such as a data file that does not exist or a failed `doctor` check.                                                                    |
| 4    | Internal bug in Hatchmark. Please report it.                                                                                                                |

## Usage diagnostics

| Code     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HM0001` | Unknown command. The diagnostic suggests the closest one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `HM0002` | Unknown option, a value that is not allowed, or an unexpected argument.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `HM0003` | Missing argument.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `HM0004` | `build`, before writing anything, found an output directory it did not write (not empty, no `_hatchmark/manifest.json`), a file it would overwrite that an earlier build did not write, a directory that contains the project, or a symbolic link as the output directory or anywhere under it, and wrote nothing (exit 2). Such a path found later, while removing the previous build's files after the new files are in place, also exits 2. `build` could not write a file into the output directory: it exits 3, and the diagnostic says whether nothing changed or the directory now mixes this build and the previous one until a build succeeds (see [build.md](build.md)). `init` would overwrite existing files, or found a directory or a symlink where it writes a file, and wrote nothing. The diagnostic lists the paths. `--force` overwrites regular files only, and init never writes through a symlink. `AGENTS.md` and `.gitignore` are always merged, never overwritten. |
| `HM0005` | `AGENTS.md` markers are not exactly one start line before one end line. Init wrote nothing. Fix the markers, or delete every marker line.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `HM0006` | `dev` or `serve` could not listen on `--port` or `--host`, for example because the port is in use, the host is not an address of this machine, or permission was denied. Exits 3. Without `--port`, dev takes the next free port on its own; serve uses 8080.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `HM0007` | `dev` could not finish watching the project within 15 seconds, usually because a directory cannot be read; the diagnostic names the file system error. Exits 3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `HM0008` | `data query` got something other than exactly one SELECT, or the query reads or writes a file that is not a source. Nothing ran. Exits 2.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `HM0009` | `data query` failed in DuckDB; the message is DuckDB's. An unknown table lists the source names. Exits 2.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `HM0010` | `skills install` (or `init`) found a symlink, FIFO or other entry that is not a regular file or directory on the way to a skill directory or inside it, a path it cannot read or write (`EACCES`, `EPERM`, `EROFS`, `ENOSPC`), a copy changed since it was installed, a `hatchmark` skill directory without `.hatchmark-skill.json` (Hatchmark did not write it), or `--scope user` without `HOME`. It also gives `HM0010` when it cannot add the `hatchmark` server to `.mcp.json` or `.codex/config.toml` (see [MCP client config](#mcp-client-config)). Preflight failures write nothing. A later write failure can leave the project, skill, or some MCP configuration in place. Fix the reported path and rerun `skills install`. The diagnostic lists the paths. `--force` replaces a changed copy, or a skill directory or server entry Hatchmark did not write; nothing writes through a symlink. Exits 2.                                                                          |
| `HM0011` | `render` found no Chromium-based browser to draw with: `HATCHMARK_BROWSER` does not start, or there is no Chromium headless shell, Chrome or Edge. Exits 3. Install Chrome, set `HATCHMARK_BROWSER`, or rerun with `--install-browser` to download the Chromium headless shell once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `HM0012` | `suggest` did not get the suggestion accepted: no network (suggestion not sent), an answer other than 201 (rejected by the service, with the status; for 429 the help line says when to try again), or no answer within 10 seconds (delivery unconfirmed). Exits 3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## data

`hatchmark data` lets you (or an agent) look at the data before writing metrics and dashboards. Both
subcommands read each source with the same reader options `build` uses, so the types they print are
the types metrics see. The session time zone is UTC: timestamps with an offset print in UTC.

`hatchmark data describe <source>` prints, for each column, its DuckDB type, a `kind` (`time`,
`number`, `boolean`, `text` or `other`), the number of nulls and of distinct non-null values, and
the min and max of `time` and `number` columns. It also prints the row count and the first rows in
file order (`--limit <n>`, default 5, `0` for none). A lookup source is not a file; describe the
sources it joins. A `postgres`, `mysql`, `sqlserver` or `bigquery` source is read from a local
copy, using the same copy mechanism as `build`. A matching copy younger than `max_age` is reused,
except for PostgreSQL sources with `read: aggregate`. Otherwise, the rows are fetched into
`.hatchmark/tmp` and removed when the command finishes. If a fetch is needed, an unset or
empty connection variable gives `HM2040` and a failed connection gives `HM2041`.

`hatchmark data query "<sql>"` runs one SELECT statement. Each file or database source is a table named
after the source, and `sources` lists them; a CTE of the same name hides the source. A missing or unreadable
source gives `HM2010` or `HM2015` only when the query reads it. The query cannot read files other than the sources or write anything: any other statement,
more than one statement, or a file access gives `HM0008`, and nothing runs. A DuckDB error gives
`HM0009` with DuckDB's message. At most `--limit` rows print (default 100, at most 10000), and
`truncated` says whether the query had more. Values are DuckDB's, before the rounding `build` applies
to displayed numbers.

```json
{
  "format_version": "1",
  "sql": "SELECT region, count(*) AS n FROM orders GROUP BY 1",
  "sources": ["orders"],
  "limit": 100,
  "columns": [{ "name": "region", "type": "VARCHAR" }, { "name": "n", "type": "BIGINT" }],
  "rows": [["South", 562], ["West", 366]],
  "truncated": false
}
```

Rows are arrays in column order. Integers beyond ±2^53, and DECIMAL values a JSON number cannot
hold exactly, are strings, so no digit is lost; dates are `YYYY-MM-DD` text and timestamps are DuckDB's text.

## query

`hatchmark query` reads metric values the way a dashboard computes them, for scripts and agents that
need a number without building a page. The question becomes a one-block dashboard (a KPI per metric,
a line with `--grain`, or a table with `--by`) and runs through the same plan, executor and
formatting as `build`, so a value matches the card that shows the same metric, period and filters.

```sh
hatchmark query revenue --range last_complete_quarter --compare previous_year
hatchmark query revenue --dashboard sales
hatchmark query revenue --grain month --by region --range year_to_date
hatchmark query revenue orders --by country --where channel=Direct,Partner --sort revenue --limit 10
```

- `--range` takes a named range such as `last_90_days` or `year_to_date`, or `first..last` days with
  both days included. `--as-of` takes `latest_data` (default), `latest_common_data` or a date.
- `--compare` (`none`, `previous_period`, `previous_year`) applies to single values only.
- `--by` takes up to two columns; with `--grain` it splits the series by one column and one metric.
  `--sort <name>[:asc|desc]` and `--limit <n>` (1 to 500, default 50) order and cut the groups;
  the groups past the limit fold into one Other row. Totals and Other rows are recomputed from the
  rows, never added up, so counts of distinct values and averages stay right.
- `--where` keeps rows by one column: `region=West`, `channel=Direct,Partner` (any of),
  `region!=West`, `amount>=100`. Each value is passed as written, as a JSON string filter is, so on a number column it compares exactly, however many digits it has. `!=` keeps rows where
  the column is empty, as the `neq` filter does. The filters apply to every metric, so a column one
  of the metrics' sources lacks gives `HM2052`.
- `--segment <name>` turns a segment on; `--dashboard <name>` starts from that dashboard's period,
  select defaults and default segments.
- `--query <json|@file|->` takes the whole question as one JSON object instead: every range form
  and every filter operator of the dashboard grammar except `in_table` and `not_in_table`, which
  belong in a segment, with the fields `metrics`, `range`, `as_of`, `compare`, `grain`, `by`,
  `filters`, `segments`, `sort`, `limit` and `dashboard`. It can't be combined with the other
  options. A question that has no single answer, such as `--limit` on a series or `--compare` with
  `--by`, gives `HM3007` with a JSON Pointer to the field.
- Queries group, filter and sort only by the columns the project shows, plus those `query.columns`
  opens (see [project.md](project.md#metric-queries)); any other column gives `HM2052`. The column
  must be exposed and known for every source the metrics read (or named explicitly in the project
  when a source's schema cannot be read), so a ratio over two sources can use only the columns
  both offer.
- Errors and warnings about the query itself (an unknown metric, a bad field, a column the project
  doesn't show) keep their message. Every other diagnostic, such as a source the database can't read
  (`HM2015`) or a warning about the data, gives only its code and title, because its full text can
  quote data values, expressions, or columns the project doesn't open to queries. `hatchmark build`
  and `hatchmark check` print the details.
- `--quiet` prints nothing for an answer without warnings.

Human output is a few lines built only from the formatted text: one line per value with its
comparison, or a Markdown table of at most 50 rows, then the definition files, the as-of date and
the dashboard blocks that show the same numbers. JSON output is the diagnostic report plus the answer:

```json
{
  "format_version": "1",
  "ok": true,
  "kind": "value",
  "metrics": {
    "revenue": { "label": "Revenue", "format": { "type": "currency" }, "better": "up" }
  },
  "window": {
    "range": "last_12_months",
    "compare": "previous_period"
  },
  "values": [
    {
      "metric": "revenue",
      "value": 257312.4,
      "formatted": "$257K",
      "current": { "start": "2025-10-31", "end": "2026-10-31" },
      "previous": 200231.9,
      "previous_formatted": "$200K",
      "change_pct": 0.285,
      "change_formatted": "+28.5%",
      "direction": "good"
    }
  ],
  "provenance": {
    "definitions": { "revenue": { "file": "metrics/revenue.yaml" } },
    "as_of": "2026-10-31",
    "plan": { "hash": "…" }
  },
  "matches": [{ "dashboard": "sales", "block": "revenue", "metrics": ["revenue"] }],
  "diagnostics": []
}
```

`kind` `"series"` gives `series` (`buckets`, `labels` and one line per metric or split value, with
partial buckets marked) and `"rows"` gives `rows` (`items`, `other`, `total`, and `groups` before
the limit) in place of `values`. Every number comes with the text the page shows for it.

## mcp

`hatchmark mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server for the
project at `--cwd` (default: the current folder), speaking JSON-RPC on stdin and stdout. It is
read-only and has four tools, listed in this order:

| Tool              | What it returns                                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_metrics`    | Every metric with its label, description, type, format and the dashboards that show it, plus the segments. `search` matches words in names, labels and descriptions. Reads files only. |
| `describe_metric` | One metric's description, definition summary, format, whether it adds up across groups, its grains, and the columns a question may use, each with up to 20 values from the data.       |
| `query_metric`    | The answer `hatchmark query --query` gives for the same JSON: values, a series or rows with their formatted text, as-of date and definitions.                                          |
| `list_dashboards` | Every dashboard with its period, filters and blocks, and the metrics each block shows. Reads files only.                                                                               |

- Hatchmark MCP only reads: no tool changes data, sources or project files. Each tool tells the
  client so with the hints `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`
  and `openWorldHint: false`, over stdio and over HTTP alike.
- Every tool takes an optional `project`: the project's name. Any other name is refused.
- Each call reads the project's files again, so an edit shows up on the next call. Calls run one at a
  time, open sources read-only and reuse `.hatchmark/cache/` like `build`. A call whose client
  cancels it or disconnects before its turn is dropped without running.
- Each result carries its JSON in `structuredContent`, matching the tool's output schema, and a
  short text for the model: at most 50 lines and 2,000 characters, a closing notice included. In
  the text, every value, label and title stays on one line and is cut to 200 characters, with control,
  direction-override and line or paragraph separator characters replaced by spaces.
- A whole result, text included, over 60,000 characters is refused with `HM0002` and a fix (fewer
  rows, metrics or groups).
- `query_metric` checks a question as `hatchmark query --query` does, so a malformed one gets the same
  `HM3001` to `HM3007` codes.
- Errors come back as the diagnostic report the CLI prints, with `isError` set, under the same text
  and size caps. Questions reach only the columns described in [query](#query), and diagnostics
  follow the same rules.
- With no project at `--cwd`, the server still starts and every tool returns the fix.

`hatchmark init` and `hatchmark skills install` add the server to the project's `.mcp.json`
(Claude Code) and `.codex/config.toml` (Codex); see [MCP client config](#mcp-client-config). To
connect another project or agent by hand:

```sh
claude mcp add hatchmark -- npx hatchmark mcp --cwd /path/to/project
```

If you built Hatchmark from a clone ([quickstart.md](quickstart.md#install)), run this from the
project you open in Claude Code. Use the absolute path to the built CLI; the agent host does not
see the quickstart's shell alias.

```sh
claude mcp add hatchmark -- node /home/me/hatchmark/packages/hatchmark/dist/cli/bin.js mcp --cwd /path/to/project
```

## init

`hatchmark init` writes the same bytes every time for the same name and template. It never runs
git or installs packages. With `--force`, it overwrites only the files it writes and reports them as
`created`, `updated` or `unchanged`. It resolves the directory it initialises once with realpath, so symlinks above it (such as
macOS `/tmp` and `/var`) are fine. Inside that directory it never writes through a symlink: a
symlinked file or subdirectory where it writes gives `HM0004`. It never
writes to an existing `CLAUDE.md`. When that file does not include `@AGENTS.md`, it adds a note to the result.
In `AGENTS.md` it replaces the block between exactly one `<!-- hatchmark:start -->` line and one
later `<!-- hatchmark:end -->` line, each alone on its line (surrounding spaces are fine), or appends a block when there are no marker lines. With any
other combination, including marker text that shares a line with anything else, it changes nothing and reports `HM0005` with the marker lines.
It writes `compose.yaml`, which runs `hatchmark serve` in the image of the same version ([production.md](production.md#docker-compose)), and
`hatchmark.env.example`, a starting template for the environment variables the sources name, and adds `hatchmark.env` to
`.gitignore`. It never overwrites either file, even with `--force`, and writes no `compose.yaml` when the
project already has `compose.yml`, `docker-compose.yaml` or `docker-compose.yml`; it adds a note to the
result instead.
It also installs the agent skill into `.claude/skills/hatchmark/` and `.agents/skills/hatchmark/` inside the project, as
`hatchmark skills install` does (see [skills](#skills)), and lists them in `skills`; `--force` then also replaces a skill directory
Hatchmark did not write. A skill directory it cannot write safely, such as a symlinked `.claude`, gives `HM0010` before init
writes anything. It adds the `hatchmark` MCP server to `.mcp.json` and `.codex/config.toml` the same way
(see [MCP client config](#mcp-client-config)) and lists them in `mcp`; a config it cannot write safely also gives
`HM0010` before init writes anything.

## docs

`hatchmark docs` reads the docs that ship inside the installed package (`node_modules/hatchmark/docs/`),
so what it prints always matches the version that runs your project, offline.

- `hatchmark docs` lists the topics: each page's path without `.md` (`index` for the README), such as
  `metrics` or `components/table`. A component page also answers to its short name, `table`.
- `hatchmark docs <topic>` prints a page as it is.
- `hatchmark docs <topic>#<section>` prints one section, from its heading to the next heading of the
  same or a higher level. The section is the heading's anchor as GitHub writes it: lower case,
  punctuation dropped, spaces as `-`, and `-1`, `-2` for repeated headings.
- `hatchmark docs --search "<words>"` lists the sections whose own text (without their subsections)
  holds every word, case-insensitive, best first, at most `--limit` (default 10). Each result has the
  `section` to print it, its `title`, the `line` in the page and a `snippet`.

JSON results carry `version`. A page or section result has `topic`, `path`, `title` and `content`.

## skills

Hatchmark ships an [Agent Skills](https://agentskills.io/specification) package in the installed
package (`node_modules/hatchmark/skills/hatchmark/`): a short `SKILL.md` with the workflow for
coding agents (look at the data, write one YAML file per thing, `hatchmark check --json` after every
edit, `hatchmark explain`, `hatchmark docs`) and `references/` pages that point into these docs.
Agents load it when a task is about Hatchmark dashboards, metrics or sources.

`hatchmark skills install [--agent claude|codex] [--scope project|user] [--force]` copies it into
the directories each agent reads skills from:

| `--agent` | `--scope project` (default, under `--cwd`) | `--scope user` (under `HOME`) |
| --------- | ------------------------------------------ | ----------------------------- |
| `claude`  | `.claude/skills/hatchmark/`                | `~/.claude/skills/hatchmark/` |
| `codex`   | `.agents/skills/hatchmark/`                | `~/.agents/skills/hatchmark/` |

Claude Code reads skills from `.claude/skills/` and `~/.claude/skills/`. OpenAI Codex reads
`.agents/skills/` from the working directory up to the repository root and `~/.agents/skills/`;
that directory is the cross-agent convention other Agent Skills tools, such as GitHub Copilot in
VS Code, read too. Without `--agent`, install writes both.

The installed `SKILL.md` is the bundled one with `metadata: { hatchmark-version: "<version>" }`
added to its front matter (with the file's own line endings), always the version of the CLI that
wrote it; every other file is copied byte for byte. Install also writes `.hatchmark-skill.json` next
to them: the version and the SHA-256 of every file it wrote. That manifest marks a directory as
Hatchmark's and tells an untouched copy from an edited one:

- A directory that does not exist is `created`.
- A copy whose files all match the manifest is clean. A clean copy with the bundled files is
  `unchanged`; any other clean copy, such as one from another version, is `updated` without asking.
  Install replaces the whole directory, so files the bundle no longer has go away.
- A copy with a changed, added or deleted file is `modified`, and a `hatchmark` skill directory
  without a manifest was not written by Hatchmark. Install refuses both with `HM0010` unless you
  pass `--force`, which replaces them.
- A symlink, FIFO or anything else that is not a regular file or directory on the way to the skill
  directory or inside it (such as `.claude/skills` linked elsewhere) gives `HM0010`, even with
  `--force`. So does a path that cannot be read or written (`EACCES`, `EPERM`, `EROFS`, `ENOSPC`),
  with the path and the error.

Install checks every target first, then writes each new copy into a staging directory next to its
target, then swaps the copies in. If anything fails before every copy is in place, it removes what
it staged, puts back any copy it had moved aside, and writes nothing. Once the new copies are in
place the install has succeeded (exit 0). It then deletes the previous copies; one it cannot delete
is named in `warnings` (human output: a `warning:` line), so you can remove the leftover
`.hatchmark-old-*` directory yourself.

```json
{
  "format_version": "1",
  "ok": true,
  "version": "0.0.0",
  "skills": [
    {
      "agent": "claude",
      "scope": "project",
      "path": "/work/shop/.claude/skills/hatchmark",
      "status": "created"
    },
    {
      "agent": "codex",
      "scope": "project",
      "path": "/work/shop/.agents/skills/hatchmark",
      "status": "unchanged"
    }
  ],
  "mcp": [
    { "agent": "claude", "path": "/work/shop/.mcp.json", "status": "created" },
    { "agent": "codex", "path": "/work/shop/.codex/config.toml", "status": "unchanged" }
  ],
  "warnings": []
}
```

### MCP client config

At `--scope project`, install also adds the `hatchmark` server (see [mcp](#mcp)) to each agent's
project MCP config and lists the files in `mcp`. At `--scope user` it writes none, because the server
serves the project it starts in.

| `--agent` | File                 | Entry                     |
| --------- | -------------------- | ------------------------- |
| `claude`  | `.mcp.json`          | `mcpServers.hatchmark`    |
| `codex`   | `.codex/config.toml` | `[mcp_servers.hatchmark]` |

The entry runs `npx hatchmark mcp` when the project's `package.json` lists `hatchmark` in
`dependencies` or `devDependencies`, so the server matches the version the project pins, and
`npx -y hatchmark@<version> mcp` with the CLI's own version otherwise. A CLI built from a clone of
the repository, not installed from npm, writes `node <absolute path of its dist/cli/bin.js> mcp`
instead, so the server is the same build. Codex reads a project's `.codex/config.toml` once you
trust the project.

- Install changes only its own entry: it replaces the `hatchmark` value in `mcpServers`, or inserts
  one member, or replaces the `[mcp_servers.hatchmark]` table (with its subtables), or appends one,
  and checks that every byte outside that span is unchanged and that the file parses to the same
  settings plus its entry. When it cannot, for example for an inline `mcp_servers = { ... }` map, it
  writes nothing and gives `HM0010` with the entry to paste by hand.
- An entry is Hatchmark's only when its bytes are exactly the ones Hatchmark writes:
  `{ "command": "npx", "args": ["hatchmark", "mcp"] }` or the same with
  `["-y", "hatchmark@<semver>", "mcp"]`, or, from a CLI built from a clone, `{ "command": "node",
  "args": ["<that CLI's own bin.js>", "mcp"] }` in `.mcp.json`, and the three-line table (or, inside an
  inline `mcp_servers = { ... }` table, the one `hatchmark = { ... }` pair) in `config.toml`. Such
  an entry is `unchanged` when it matches and `updated` otherwise, such as one pinned to another
  version. A `node` entry for any other path is not Hatchmark's. Any other `hatchmark` entry is refused with `HM0010` unless you pass `--force`, which
  replaces it.
- A symlink on the way to the file, a file that does not parse, is not valid UTF-8 or starts with a byte order mark, or a path that
  cannot be read or written gives `HM0010`, even with `--force`; when the file is the problem, the
  message carries the entry to paste. For an inline `mcp_servers = { ... }` table that entry is
  the `hatchmark = { ... }` pair to add inside it.
- Install checks the configs with the skill directories, before it writes anything.

`hatchmark skills status` lists each of the four directories (or those `--agent` and `--scope`
pick) with the `version` from its manifest and a `status`: `missing`, `current`, `stale` (a clean
copy of another version), `modified` (changed since it was installed), `foreign` (not written by
Hatchmark), `blocked` (install would refuse a symlink or special file there) or `unreadable`;
the last two carry a `detail` with the path. Status reads through the same checks as install, so it
never opens a FIFO or follows a symlink. `hatchmark init` stages the skill before it
writes anything and installs it at project scope for both agents. If the skill then cannot be swapped
in, init exits 2 with `HM0010` saying that it wrote the project, and its JSON and human output still
list the project files it `created`, `updated` or left `unchanged`, with an empty `skills` list. `hatchmark doctor` warns about
every `stale` copy, project or user, and prints the `hatchmark skills install --agent <agent>
--scope <scope>` command that refreshes it, shell-quoted so it can be pasted as is; for a
`modified` copy it prints the same command with `--force`. It never suggests an install for a
`blocked` or `unreadable` path, and no copy is not a warning. In a project, doctor's `mcp` check
is `ok` when `.mcp.json` or `.codex/config.toml` has the entry install would write, and warns about
an entry for another version (with the command that refreshes it), a `hatchmark` entry Hatchmark did
not write (which it leaves), a config it cannot read or parse, or no entry at all. It names a
`hatchmark skills install` command only after running that command's checks, including whether
it can write the skill directories, so the command succeeds; otherwise it says why the command
would fail and prints the entry to paste by hand.

## test

`hatchmark test` runs every test in the project, or those of the metrics and sources it names, and
exits 1 when one fails, so it fits a CI step. Metric tests are described in
[metrics.md](metrics.md#tests) and row-count tests in [project.md](project.md#row-count-tests). Each
test reads the data through the same queries as `build`, so a pinned number is the number a
dashboard shows.

Before a test is read, the project is checked as `hatchmark check` checks it. Any error stops the
run: no test runs, `results` is empty, and the exit code is the one `check` gives for that error.

The JSON report is the `check` report (`format_version`, `ok`, `error_count`, `warning_count`,
`diagnostics`) plus `passed`, `failed`, `errors` (tests that could not run, such as a missing
fixture file or a metric the planner can't evaluate yet) and one entry per test in `results`:

- Always: `kind` (`metric` or `source`), `target`, `index`, `file`, `pointer` and `status`
  (`pass`, `fail` or `error`). `name` when the test has one.
- When the test was read: `expected` and `actual`. `actual` is `null` when the metric has no value.
- `difference` (actual minus expected) when both are numbers. A test with `by` gives `actual` and
  `difference` per group, with `null` for a group without a value.

Diagnostics: `HM4030` for each test whose value was compared and differs, `HM4031` (a warning) for
a test that reads past the data, and the reason for each test that could not run. A failed test
without `by` carries an unsafe fix that pins the actual value; one with `by` doesn't.

Exit codes: 0 when every test passed. Otherwise: 2 for an error in `hatchmark.yaml`, a name that is
no metric or source, or no project; 3 when the only errors are missing data or fixture files; 1 for
anything else, a failed test or an error in a metric file included; 4 for an internal error
(`HM9001`). Every one of these reports has the fields above, with empty `results` when no test ran.

## dev

`hatchmark dev` serves the project at `http://localhost:5173/` (or the next free port) with the same
renderer, runtime and fonts as `hatchmark build`, at the same URLs: `/<dashboard>/` for each
dashboard, and `/` as the index when there is more than one (with one dashboard, `/` redirects to
it). It writes nothing into the project.

It watches `hatchmark.yaml`, the metrics, segments and dashboards directories, every data file
a source names and the `brand.logo` file. On a save it reloads the project and re-runs only the
dashboards the change can affect: the edited dashboard, the dashboards that show an edited metric
or whose queries change, and the dashboards whose queries read an edited data file. Everything
re-runs when `hatchmark.yaml` or a segment changes, or when the logo content changes. It then
compares each card with the page in the browser:

- Changed cards, or single KPIs in the KPI strip, are pushed over Vite's HMR connection and swapped
  in place, and the browser runtime is attached to them again, so tooltips and grain switches work.
  A swapped card keeps the grain the reader picked on it, or else the header grain filter's. The
  rest of the page, scroll position included, is left alone.
- A structural change reloads the page: a block added, removed or moved, a changed span or block
  type, or anything outside the grid (title, description, filters, period, footer, theme).
- An open page of a dashboard that was removed or renamed reloads into a "Dashboard removed" page
  (status 404), which reloads into the live dashboard when its file comes back. This holds for a
  page whose dashboard never built, too. The index reloads when a dashboard is added, removed or
  retitled, or the project name, `palette` or logo changes.

A data file that several sources read re-runs every dashboard that reads any of them. The file
watcher ignores a second change to a file within 50 ms of the first, so dev checks each file again
100 ms after rebuilding it and rebuilds once more if it changed in between.

When check or a dashboard's queries report errors, dev prints them in the terminal and lays them
over the page in the same format as `hatchmark check`, in the West Coast theme's colours, light or
dark. The page under it shows the last good build. The overlay clears on the next good build.

`--port <n>` fails with `HM0006` when the port is taken instead of choosing another one.
`--host 0.0.0.0` serves the local network; dev serves only the pages and their assets, never the
project's files. It is for previewing on your own devices while you edit, such as a phone, not for
sharing dashboards: dev has no sign-in, so anyone who can reach the address sees the data. To share
pages, build them and publish them behind access control
([build.md](build.md#who-can-see-the-pages)). `--open` opens the page in the default browser.

Output: in human mode dev prints the URL on stdout, then rebuild notes and diagnostics on stderr.
In JSON mode it prints one line on stdout once the server is ready and nothing more there:

```json
{
  "format_version": "1",
  "ok": true,
  "url": "http://localhost:5173/sales/",
  "urls": ["http://localhost:5173/"]
}
```

Diagnostics go to stderr in both modes. Dev runs until it is stopped with Ctrl-C (SIGINT) or SIGTERM,
then exits 0. Without a `hatchmark.yaml` it exits 2 before starting. Dev never changes what
`build` writes: the build output holds no Vite or HMR code.

## suggest

`hatchmark suggest` sends a feature suggestion to the Hatchmark team, without a GitHub account. It
sends a title, a description, an optional email for a reply, the Hatchmark version, and the block
type and diagnostic codes you pass with `--component` and `--code`. It never reads your project:
no specs, data, SQL, paths or project names. [suggest.md](suggest.md) describes the request field by field.

```sh
hatchmark suggest --title "Bubble maps for totals" \
  --body "Show revenue by state as sized circles instead of shading." \
  --component map --code HM5040
```

Run by a person in a terminal (human output, stdin and stdout both terminals, no AI agent detected
and `CI` not set), it asks only for what the
flags leave out: a title, a description that ends with an empty line, and an optional email. It then
prints everything it will send and the privacy notice and asks `Send? [y/N]`; anything but `y` or
`yes` sends nothing. `--yes` skips the question.

Run by an agent, in CI, with `--json`, or with stdin or stdout not a terminal, it never asks, and
`--format human` does not change that. A missing
`--title` or `--body` is a usage error (`HM0003`). Without `--yes` it sends nothing and prints
`{"format_version": "1", "sent": false, "endpoint": "...", "payload": {...}, "privacy": "...", "send": "..."}` with
exit 0: `endpoint` is the URL it would post to, `payload` is the exact request body, and `send` is
the shell-quoted command that sends it there with `--yes` (it sets `HATCHMARK_API_URL` to that
endpoint's origin, so it posts there whatever the shell has set). Show the payload to the person, and run `send` only after they agree. With `--yes`
it sends and prints `{"format_version": "1", "sent": true, "id": "sg_...", "endpoint": "..."}`.
It never follows a redirect.

`--body -` reads the description from stdin, and a value that starts with `-`, such as a list, needs the `--body=<text>` form. `--from <file>` reads a JSON file shaped like
`payload`; flags win over it, and its `context.version` is replaced by the running version.
Every field is checked before anything is shown or sent, with the same rules as the service (exit 2,
`HM0002`), and so is the size of the whole request: at most 16384 bytes of UTF-8 JSON.

`hatchmark check` points here: a diagnostic about a feature Hatchmark does not offer carries a
`suggest` field with the start of the command (`--component` and `--code`), and human output ends
with one `Missing something? Suggest it: ...` line (see [diagnostics.md](diagnostics.md)). An
agent adds `--title` and `--body`, written from what the user wants and never copied from project
files or data, and runs it without `--yes` to get the preview. A person can run the line as it
is: the command asks for what is missing and sends only after they answer `y` to `Send? [y/N]`.

A failed send prints a diagnostic report with `sent: false`, or `sent: null` when the request may
have arrived without an answer:

| Outcome                                                                                         | Exit | Code     |
| ----------------------------------------------------------------------------------------------- | ---- | -------- |
| The service rejected a field (HTTP 422)                                                         | 2    | `HM0002` |
| Too many suggestions from this network (429)                                                    | 3    | `HM0012` |
| The service is unavailable (5xx)                                                                | 3    | `HM0012` |
| The service answered with a redirect (3xx)                                                      | 3    | `HM0012` |
| No network (DNS, connection refused, TLS)                                                       | 3    | `HM0012` |
| No answer within 10 seconds, or the connection dropped after the request went out: `sent: null` | 3    | `HM0012` |
| The request was malformed (400, 413, 415): a bug                                                | 4    | `HM9001` |

Only a connection that fails before the request goes out says "suggestion not sent". Any answer
other than 201 says "rejected by the service (<status>)"; for 429 the help line says when to try
again. No answer says "delivery unconfirmed", and the help line warns that sending it again may
deliver it twice. Nothing is queued or sent later. When a person typed
the suggestion at the prompts, it is saved as JSON in the system temporary directory, and the output
ends with the `hatchmark suggest --from <path>` command that sends it.

## serve

`hatchmark serve` is the production server: it builds the project at once, then on a schedule,
and serves the last good build at `http://localhost:8080/` with the same URLs as `build`. A failed
build never replaces the good one. [production.md](production.md) covers running it in Docker next
to your database.

| Option                 | Meaning                                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--every <duration>`   | Rebuild this often, counted from the start of each build: `30m`, `1h`, `1d`. Default `1h`.                                                                     |
| `--at <HH:MM,...>`     | Rebuild every day at these times instead.                                                                                                                      |
| `--tz <zone>`          | The IANA time zone of `--at`. Default `UTC`.                                                                                                                   |
| `--timeout <duration>` | Stop a longer build and record it as failed. Default: twice the slowest of the last 20 good builds, at least the interval up to `1h`; `1h` until one succeeds. |
| `--port <n>`           | Default 8080. `HM0006` when it is taken.                                                                                                                       |
| `--host <host>`        | Default `localhost`; `0.0.0.0` serves the network.                                                                                                             |
| `--state-dir <dir>`    | The build cache, builds and run history. Default `HATCHMARK_STATE_DIR`, else `.hatchmark/serve`. It must be outside the project or inside its `.hatchmark/`.   |
| `--out <dir>`          | Also write each good build to this directory.                                                                                                                  |

Each build runs as a separate process on a copy of the project in the state directory, with the
same environment variables. It writes the same pages as `hatchmark build`, plus a hidden footer
update time and banner that read serve's `/_hatchmark/status.json`. Besides the pages, serve answers `/healthz`,
`/readyz`, `/status` and `/_hatchmark/status.json`; see
[production.md](production.md#health-checks). `HATCHMARK_WEBHOOK_URL` turns on the
[webhook](production.md#webhook). With `HATCHMARK_MCP_TOKENS` set to named tokens
(`alice=<token>,ci=<token>`), serve also answers MCP at `/mcp` for clients that send one of them as
a bearer token; see [production.md](production.md#agents-over-mcp).

Output: one JSON line per event in JSON mode (`listening` (with the MCP token names, or `null`), then `build` after each build, `mcp` per MCP request
(the token's name or `null`, the HTTP method and status), `late`
and `recovered` when the data turns late and up to date again, `webhook` after each delivery, and
`out` when `--out` can't be written), or one readable line each in human mode. serve runs until it is
stopped with Ctrl-C (SIGINT) or SIGTERM, stops a build in progress, and exits 0.
