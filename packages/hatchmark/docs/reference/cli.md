# Command line

`hatchmark <command> [options]`. Commands never prompt, so a script or an agent runs them the way a
person does; the one exception is [suggest](#suggest) run by a person in a terminal.
`hatchmark <command> --help` shows a command's options and an example.

| Command                                 | What it does                                                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`init [dir]`](#init)                   | Creates a project with sample data, metrics and a dashboard.                                                                                        |
| `check [paths...]`                      | Checks the specs, their references and the data columns. `--sql` prints each block's SQL, `--fix` applies safe fixes, `--strict` fails on warnings. |
| [`data`](#data)                         | Describes a source, or runs one read-only SELECT over the sources.                                                                                  |
| [`build`](build.md)                     | Writes the dashboards as static HTML pages to `outDir`.                                                                                             |
| [`dev`](#dev)                           | Serves the dashboards locally and updates them on every save.                                                                                       |
| [`serve`](#serve)                       | Rebuilds on a schedule and serves the last good build.                                                                                              |
| [`render <dashboard>`](render.md)       | Renders a dashboard or one block to PNG, or a dashboard or report to PDF.                                                                           |
| [`query <metric>...`](#query)           | Prints the numbers a dashboard would show for some metrics.                                                                                         |
| `explain <code>`                        | Explains a diagnostic code and how to fix it.                                                                                                       |
| [`explain <metric>`](#printing-the-sql) | Prints the SQL build runs for a metric, or for a block with `--dashboard` and `--block`.                                                            |
| [`test`](#test)                         | Runs the tests pinned in metric and source files.                                                                                                   |
| [`docs`](#docs)                         | Prints or searches the docs of the installed version.                                                                                               |
| `schema [kind]`                         | Prints the JSON Schema of a project, metric or dashboard file.                                                                                      |
| [`mcp`](#mcp)                           | Serves the project's metrics to an AI agent over MCP.                                                                                               |
| [`skills`](#skills)                     | Installs or shows the Hatchmark agent skill.                                                                                                        |
| `doctor`                                | Checks that this machine can run Hatchmark, and the project's agent setup.                                                                          |
| [`suggest`](#suggest)                   | Sends a feature suggestion after showing what it sends.                                                                                             |
| [`telemetry`](telemetry.md)             | Shows or turns off anonymous usage data.                                                                                                            |
| `version`                               | Prints the Hatchmark and Node.js versions.                                                                                                          |

## Output

Commands print text in a terminal and one line of JSON on stdout otherwise: when stdout isn't a
terminal, when an AI coding agent runs them, or with `--json`. `--format human|json` picks one
explicitly and wins over both. Logs go to stderr, so stdout holds exactly one result.

- Every JSON result has `format_version: "1"`. Check results and every error, usage errors included,
  use the [diagnostic report](diagnostics.md).
- `--help` in JSON mode prints the usage, options and example as JSON.
- Colour is on in a terminal unless you pass `--no-color` or set `NO_COLOR`.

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

## Printing the SQL

`hatchmark explain <metric>` prints the SQL build runs for one metric, by month over
`last_12_months` as of `latest_data`, with the metric's own filters and no dashboard filters.
`hatchmark explain --dashboard <name> --block <id>` prints one block's queries, and
`hatchmark check --sql` every block's, each filter at its default and one query per grain.

- The SQL is the text the DuckDB executor runs. Human output inlines each value as a typed literal;
  JSON keeps the `$hm_pN` parameters and lists their values.
- `explain` also says whether the next build would reuse each query from the
  [build cache](build.md#build-cache): `hit`, `stale` and what changed, `miss`, or `off`.
  It never writes the cache.
- `check --json --sql` adds `sql: [{ dashboard, block, queries }]`. `check --json` and `build --json`
  add `distinct_sets`, which says for each multiple select whether a set of values shows an exact
  distinct count ([dashboards.md](dashboards.md#multiple-values)).
- Nothing runs when check finds an error.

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

## data

`hatchmark data` looks at the data before you write metrics. Both subcommands read sources with the
same options `build` uses, so the types they print are the types metrics see. Timestamps print in
UTC.

### data describe

`hatchmark data describe <source> [--limit <n>]` prints each column's DuckDB type, its `kind`
(`time`, `number`, `boolean`, `text` or `other`), null and distinct counts, and the min and max of
time and number columns, then the row count and the first rows (default 5).

- A database source is read from a local copy, as `build` reads it. A missing connection variable
  is HM2040 and a failed connection HM2041.
- A lookup source isn't a file; describe the sources it joins.

### data query

`hatchmark data query "<sql>" [--limit <n>]` runs one SELECT. Each source is a table named after it.

- Anything but one SELECT, or a read of a file that isn't a source, is HM0008, and nothing runs. A
  DuckDB error is HM0009.
- At most `--limit` rows print (default 100, at most 10,000); `truncated` says whether there were
  more. Values are DuckDB's, before the rounding `build` applies.
- Integers beyond ±2^53 and DECIMAL values a JSON number can't hold exactly are strings.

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

## query

`hatchmark query` reads metric values the way a dashboard computes them, through the same plan,
executor and formatting, so a value matches the card that shows the same metric, period and
filters.

```sh
hatchmark query revenue --range last_complete_quarter --compare previous_year
hatchmark query revenue --dashboard sales
hatchmark query revenue --grain month --by region --range year_to_date
hatchmark query revenue orders --by country --where channel=Direct,Partner --sort revenue --limit 10
```

| Option                      | Description                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `--range <range>`           | A [named range](dashboards.md#range), or `first..last` days, both included.                                        |
| `--as-of <date>`            | `latest_data` (default), `latest_common_data` or a date.                                                           |
| `--compare <compare>`       | `none`, `previous_period` or `previous_year`. Single values only.                                                  |
| `--grain <grain>`           | Return a series.                                                                                                   |
| `--by <column>`             | Up to two columns; with `--grain`, one column and one metric.                                                      |
| `--sort <name>[:asc\|desc]` | Order the groups.                                                                                                  |
| `--limit <n>`               | 1 to 500, default 50. The rest fold into one Other row, recomputed from rows.                                      |
| `--where <filter>`          | `region=West`, `channel=Direct,Partner`, `region!=West`, `amount>=100`. Applies to every metric.                   |
| `--segment <name>`          | Turn a segment on.                                                                                                 |
| `--dashboard <name>`        | Start from that dashboard's period, select defaults and segments.                                                  |
| `--query <json\|@file\|->`  | The whole question as one JSON object ([below](#the-whole-question-as-json)). Not combined with the other options. |
| `--quiet`                   | Print nothing for an answer without warnings.                                                                      |

- Queries group, filter and sort only by the columns the project shows, plus those `query.columns`
  opens ([metric queries](project.md#metric-queries)). Any other column is HM2052. A column must be
  known for every source the metrics read, so a ratio over two sources can use only the columns
  both offer.
- `--where` passes each value as written, so a number column compares exactly. `!=` keeps rows
  where the column is empty, as the `neq` filter does.
- A question with no single answer, such as `--compare previous_period` with `--by` or `--limit`
  on a series, is HM3007. `--compare none` with `--grain` or `--by` changes nothing.
- With `--dashboard` and nothing else that changes the page, a series or rows answer reads the
  page at its own comparison, so it gives the numbers the page's charts and tables show. Charts
  and tables show no comparison, so neither does the answer: its `window.compare` is `none`.
- Diagnostics about the data give only their code and title, since their text can quote data;
  `check` and `build` print the details.
- Human output prints the formatted values, or a Markdown table of at most 50 rows, then the
  definition files and the dashboard blocks that show the same numbers.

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

`kind: "series"` gives `series` (`buckets`, `labels` and one line per metric or split value) and
`kind: "rows"` gives `rows` (`items`, `other`, `total` and `groups`) instead of `values`.

A value read at one instant, such as a metric with `over_time: last`, can also have `current_at`
and `previous_at`, each an optional `YYYY-MM-DD` date: the local day the current or previous
value is read at, as the dashboard's KPI caption names it. Each is left out when that day is not
known, so a comparison can come without `previous_at`. Its text line names that day at the
window's unit instead of the window, as in
`Unemployment rate: 4.1% in Oct 2026, −0.30 pp vs 4.4% in Sep 2025.` Values that add up or
average over the window keep `for <window>`.

### The whole question as JSON

`--query` takes the fields `metrics`, `range`, `as_of`, `compare`, `grain`, `by`, `filters`,
`segments`, `sort`, `limit`, `dashboard` and `block`. `range` takes every range form and `filters` every
filter operator of the [dashboard grammar](dashboards.md), except `in_table` and `not_in_table`:
put those in a segment and name it in `segments`. Either one in `filters` is HM3007, with a JSON
Pointer to the field.

```sh
hatchmark query --query '{"metrics":["revenue"],"range":"year_to_date","by":["region"],"filters":[{"column":"plan","op":"in","values":["Growth","Enterprise"]}]}'
```

### One block of a dashboard

`dashboard` with `block`, a block id as `list_dashboards` gives it, answers with exactly the
numbers that block shows, for any block type: a chart, a table, a map, a waterfall or a cohort.
The block brings its own metrics, grain and groups, so `metrics`, `grain`, `by`, `sort` and
`limit` are HM3007 beside it. `range`, `as_of`, `compare`, `filters` and `segments` read the
block as the page would under them. A range the page's period filter offers, a filter that picks
values a page select offers, and segments the page's segment control offers read the page with
that pick, as a reader would see it; `segments: []` clears the selection. A block of a dashboard
on which no block reads data, such as a page of text notes, has no as-of date and no answer: the
query fails with HM4032. A block on a dashboard where any block reads data, a text block included,
answers with that dashboard's as-of date, even when none of its metrics has a time column.

```sh
hatchmark query --query '{"dashboard":"revenue","block":"waterfall_5"}'
```

The answer has `kind: "block"` and `block`: the dashboard, the block's id and type, and `data`,
every number of the block as the page assembles it. A KPI also gives `values`, a line or area
over time `series`, and a table `rows`, each with its formatted text. `matches` names the block
when the question reads the page at its defaults.

## mcp

`hatchmark mcp` runs a read-only [Model Context Protocol](https://modelcontextprotocol.io) server for
the project at `--cwd`, over stdin and stdout.

| Tool              | What it returns                                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_metrics`    | Every metric with its label, description, type, format and the dashboards that show it, plus the segments. `search` matches words in names, labels and descriptions. Reads files only. |
| `describe_metric` | One metric's description, definition summary, format, whether it adds up across groups, its grains, and the columns a question may use, each with up to 20 values from the data.       |
| `query_metric`    | The answer `hatchmark query --query` gives for the same JSON: values, a series, rows or one dashboard block, with their formatted text, as-of date and definitions.                    |
| `list_dashboards` | Every dashboard with its period, filters and blocks, and the metrics each block shows. Reads files only.                                                                               |

- No tool changes data or files, and every tool is marked read-only.
- The server reads the project once and again only when a file it read changes, so an edit shows up
  on the next call. Calls run one at a time.
- A database source is described only when a tool reads its data, once per server run. The tools
  that read files only never connect to a database.
- Each result carries JSON in `structuredContent` and a short text for the model: at most 50 lines
  and 2,000 characters. A result over 60,000 characters is refused with a fix (HM0002).
- Questions follow the rules of [query](#query): the same columns, codes and diagnostics.
- Every tool takes an optional `project` name; any other name is refused.
- With no project at `--cwd`, the server still starts and every tool returns the fix.

`hatchmark init` and `hatchmark skills install` add the server to the project's agent config
([MCP client config](#mcp-client-config)). To add it by hand:

```sh
claude mcp add hatchmark -- npx hatchmark mcp --cwd /path/to/project
```

## init

`hatchmark init [dir] [--template minimal] [--name <name>] [--force]` creates a project. It writes
the same files every time, and never runs git or installs packages.

| Writes                                  | Notes                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------- |
| `hatchmark.yaml`                        | Every setting written out.                                                                    |
| `data/`, `metrics/`, `dashboards/`      | Sample US orders data, four metrics and a dashboard. `--template minimal` writes none.        |
| `AGENTS.md`                             | A Hatchmark block between marker lines; the rest is kept.                                     |
| `.claude/skills/`, `.agents/skills/`    | The agent skill, as [skills install](#skills) writes it.                                      |
| `.mcp.json`, `.codex/config.toml`       | The `hatchmark` MCP server ([MCP client config](#mcp-client-config)).                         |
| `compose.yaml`, `hatchmark.env.example` | A production setup ([production](../guides/production.md#docker-compose)). Never overwritten. |
| `.gitignore`                            | Adds `hatchmark.env`. Merged, never overwritten.                                              |

- `--name` sets `name` in `hatchmark.yaml`, the project name shown above each page title
  ([project.md](project.md)). Without it, `hatchmark.yaml` has no name, pages lead with their own
  title, and the result says so.
- A file init would overwrite is HM0004 unless you pass `--force`, which overwrites only files init
  writes. Init never writes through a symlink.
- Init never changes `CLAUDE.md`; when it doesn't include `@AGENTS.md`, the result says so.
- In `AGENTS.md`, init replaces the block between one `<!-- hatchmark:start -->` line and one later
  `<!-- hatchmark:end -->` line, or appends one. Any other set of markers is HM0005.
- No `compose.yaml` is written when the project already has a Compose file.
- The JSON result lists every file as `created`, `updated` or `unchanged`, with `skills` and `mcp`.

## docs

`hatchmark docs` prints the docs that ship in the installed package, so they match the version that
runs your project, offline.

| Command                                           | Prints                                                                                              |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `hatchmark docs`                                  | The topics: each page's path without `.md`, `index` for the README.                                 |
| `hatchmark docs <topic>`                          | A page, by path or by its last part (`table` for `components/table`) when that is unique.           |
| `hatchmark docs <topic>#<section>`                | One section, by its heading's GitHub anchor, up to the next heading of its level.                   |
| `hatchmark docs --search "<words>" [--limit <n>]` | Sections holding every word, best first (default 10), each with the `topic#section` that prints it. |

JSON results carry `version`. A page or section has `topic`, `path`, `title` and `content`.

## skills

Hatchmark ships an [Agent Skills](https://agentskills.io/specification) package: a short `SKILL.md`
with the workflow for coding agents and `references/` pages that point into these docs.

`hatchmark skills install [--agent claude|codex] [--scope project|user] [--force]` copies it where
each agent reads skills. Without `--agent` it writes both.

| `--agent` | `--scope project` (default) | `--scope user`                |
| --------- | --------------------------- | ----------------------------- |
| `claude`  | `.claude/skills/hatchmark/` | `~/.claude/skills/hatchmark/` |
| `codex`   | `.agents/skills/hatchmark/` | `~/.agents/skills/hatchmark/` |

- `SKILL.md` carries the CLI's version in its front matter, and `.hatchmark-skill.json` records what
  was written, so install can tell an untouched copy from an edited one.
- An untouched copy is `created`, `updated` or `unchanged`. An edited copy, or a `hatchmark`
  directory Hatchmark didn't write, is HM0010 unless you pass `--force`.
- A symlink or special file on the way, or a path it can't write, is HM0010 even with `--force`.
- Install checks every target first and writes nothing if one fails.

```json
{
  "format_version": "1",
  "ok": true,
  "version": "0.1.1",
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

`hatchmark skills status` lists each skill directory with its `version` and a `status`: `missing`,
`current`, `stale`, `modified`, `foreign`, `blocked` or `unreadable`. `hatchmark doctor` warns about
stale or modified copies and prints the install command that refreshes them.

### MCP client config

At `--scope project`, install also adds the `hatchmark` server ([mcp](#mcp)) to each agent's project
config. At `--scope user` it writes none, because the server serves the project it starts in.

| `--agent` | File                 | Entry                     |
| --------- | -------------------- | ------------------------- |
| `claude`  | `.mcp.json`          | `mcpServers.hatchmark`    |
| `codex`   | `.codex/config.toml` | `[mcp_servers.hatchmark]` |

- The entry is `npx -y hatchmark mcp`. npx runs a `hatchmark` it finds installed, such as the one in
  the project's `node_modules`, before it fetches one from the registry, so installing before or
  after `init` gives the same entry.
- Under Yarn Plug'n'Play there is no `node_modules`, so npx does not find the project's install.
- Install replaces an entry an earlier version wrote, such as `npx hatchmark mcp` or
  `npx -y hatchmark@<version> mcp`, and never one you edited.
- Install changes only its own entry and leaves every other byte as it was. When it can't, it writes
  nothing, and HM0010 prints the entry to paste by hand.
- A `hatchmark` entry Hatchmark didn't write is HM0010 unless you pass `--force`.
- Codex reads a project's `.codex/config.toml` once you trust the project.

## test

`hatchmark test [metric|source ...]` runs the [metric tests](metrics.md#tests) and
[row-count tests](sources.md#row-count-tests), all or those named, and exits 1 when one fails, so it
fits a CI step. Tests read data through the same queries as `build`.

- The project is checked first; any error stops the run with `check`'s exit code.
- The JSON report is the `check` report plus `passed`, `failed`, `errors` and `results`: one entry
  per test with `kind`, `target`, `file`, `status` (`pass`, `fail`, `error`), `expected`, `actual` and
  `difference`, per group with `by`.
- A failed test is HM4030, with an unsafe fix that pins the actual value when it has no `by`. A test
  that reads past the data is HM4031.
- Exit codes: 0 all passed; 1 a test failed or a metric file has an error; 2 a `hatchmark.yaml` error,
  an unknown name or no project; 3 only missing data or fixture files; 4 an internal error.

## dev

`hatchmark dev [--port <n>] [--host <host>] [--open]` serves the project at
`http://localhost:5173/`, or the next free port, with the same renderer and URLs as `build`. Each
dashboard is at `/<dashboard>/`. The root opens the first page in the
[navigation](project.md#navigation). It writes nothing into the project.

- On a save it re-runs only the dashboards the change can affect. Changed cards swap in place and
  keep the reader's choices; a structural change, such as a block added or moved, reloads the page.
- When the navigation changes, pages refresh so their links stay current.
- Errors print in the terminal and over the page, in the same format as `check`, over the last good
  build.
- `--port` fails with HM0006 when the port is taken.
- `--host 0.0.0.0` serves your network, to preview on a phone. Dev has no sign-in, so don't use it
  to share dashboards; [build and publish](build.md#who-can-see-the-pages) them instead.
- Dev runs until Ctrl-C or SIGTERM, then exits 0. Without a `hatchmark.yaml` it exits 2.

In JSON mode it prints one line once the server is ready; diagnostics go to stderr:

```json
{
  "format_version": "1",
  "ok": true,
  "url": "http://localhost:5173/sales/",
  "urls": ["http://localhost:5173/"]
}
```

## suggest

`hatchmark suggest` sends a feature suggestion to the Hatchmark team, without a GitHub account: a
title, a description, an optional email, the Hatchmark version, and the block type and codes you
pass. It never reads your project. [suggest.md](suggest.md) describes the request field by field.

```sh
hatchmark suggest --title "Bubble maps for totals" \
  --body "Show revenue by state as sized circles instead of shading." \
  --component map --code HM5040
```

- **A person in a terminal**: it asks for what the flags leave out, shows everything it will send,
  and asks `Send? [y/N]`. `--yes` skips the question.
- **An agent, CI or JSON mode**: it never asks. Without `--yes` it sends nothing and prints the exact
  `payload`, the `endpoint` and a `send` command. Show the payload to the person and run `send` only
  after they agree. A missing `--title` or `--body` is HM0003.
- `--body -` reads stdin. `--from <file>` reads a saved payload; flags win over it.
- Every field is checked before anything is shown or sent, and the request is at most 16,384 bytes.
- It never follows a redirect, and never queues or retries.

| Outcome                                                                                         | Exit | Code     |
| ----------------------------------------------------------------------------------------------- | ---- | -------- |
| The service rejected a field (HTTP 422)                                                         | 2    | `HM0002` |
| Too many suggestions from this network (429)                                                    | 3    | `HM0012` |
| The service is unavailable (5xx)                                                                | 3    | `HM0012` |
| The service answered with a redirect (3xx)                                                      | 3    | `HM0012` |
| No network (DNS, connection refused, TLS)                                                       | 3    | `HM0012` |
| No answer within 10 seconds, or the connection dropped after the request went out: `sent: null` | 3    | `HM0012` |
| The request was malformed (400, 413, 415): a bug                                                | 4    | `HM9001` |

## serve

`hatchmark serve` is the production server: it builds the project at once, then on a schedule, and
serves the last good build at `http://localhost:8080/` with the same URLs as `build`. A failed build
never replaces the good one. [Production](../guides/production.md) covers running it in Docker.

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

- Each build runs as its own process on a copy of the project in the state directory.
- Besides the pages, serve answers `/healthz`, `/readyz`, `/status` and `/_hatchmark/status.json`
  ([health checks](../guides/production.md#health-checks)), the read-only [API](api.md) at
  `/api/v1` and `/embed/v1`, and the [embed script](../guides/embed.md) and its files at
  `/_hatchmark/static/`.
- `HATCHMARK_WEBHOOK_URL` turns on the [webhook](../guides/production.md#webhook).
  `HATCHMARK_TOKENS` (`alice=<token>,ci=<token>`) serves MCP at `/mcp` and the API at `/embed/v1`
  to clients with one of those bearer tokens ([agents over MCP](../guides/production.md#agents-over-mcp));
  `HATCHMARK_MCP_TOKENS` is read when it isn't set. `HATCHMARK_ALLOWED_ORIGINS` lists the origins
  that may read `/api/v1` with the viewer's cookies ([API](api.md#calling-from-another-origin)).
- JSON mode prints one line per event: `listening`, `build`, `mcp`, `late`, `recovered`, `webhook`
  and `out`.
- Serve runs until Ctrl-C or SIGTERM, stops a build in progress, and exits 0.

## Checks

Usage diagnostics, for problems with a command rather than with project files:

| Code   | When                                                                                                                                                                 |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HM0001 | Unknown command; the closest one is suggested.                                                                                                                       |
| HM0002 | Unknown option, a value that isn't allowed, or an unexpected argument.                                                                                               |
| HM0003 | Missing argument.                                                                                                                                                    |
| HM0004 | `build` or `init` would overwrite a file it didn't write, or write through a symlink; nothing is written. A failed write during `build` exits 3 ([build](build.md)). |
| HM0005 | `AGENTS.md` markers aren't exactly one start line before one end line.                                                                                               |
| HM0006 | `dev` or `serve` can't listen on `--port` or `--host`. Exits 3.                                                                                                      |
| HM0007 | `dev` couldn't start watching the project within 15 seconds. Exits 3.                                                                                                |
| HM0008 | `data query` got something other than one SELECT, or reads a file that isn't a source.                                                                               |
| HM0009 | `data query` failed in DuckDB.                                                                                                                                       |
| HM0010 | `skills install` or `init` can't write a skill directory or MCP config safely.                                                                                       |
| HM0011 | `render` found no Chromium-based browser. Exits 3. Try `--install-browser`.                                                                                          |
| HM0012 | `suggest` wasn't accepted: no network, a rejection, or no answer. Exits 3.                                                                                           |
