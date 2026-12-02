# Performance benchmark

This directory builds the same sales dashboard in Hatchmark, [Evidence](https://evidence.dev),
[Metabase](https://www.metabase.com) and [Apache Superset](https://superset.apache.org) from the
same generated dataset, then measures what a reader on a mid-range phone gets: JavaScript shipped,
time to the first chart, time until the region filter has updated every chart, and how long each
tool takes to turn raw data into a dashboard.

Every number comes from the scripts in this directory. Nothing is measured by hand.

## The dashboard

One page with seven visuals over orders from Nov 1, 2025 up to (not including) Nov 1, 2026, in UTC:

| Visual                      | Definition                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------- |
| Revenue                     | sum of `amount` where `status = 'paid'`                                            |
| Orders                      | count of paid orders                                                               |
| Average order value         | revenue / orders                                                                   |
| Refund rate                 | refunded orders / all orders                                                       |
| Revenue by month, by region | line chart, one series per region                                                  |
| Revenue by channel          | horizontal bars, largest first                                                     |
| Top countries by revenue    | the 15 largest countries: revenue, orders, average order value, distinct customers |

The page has one control, a region filter. The interaction measured is "show EMEA only".

| Tool      | Definition                                                                                                                        | Filter control                                                           |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Hatchmark | [`dashboards/hatchmark/`](dashboards/hatchmark/): metrics in YAML and one dashboard spec                                          | segment toggle `EMEA` (this version does not draw `select` controls yet) |
| Evidence  | [`dashboards/evidence/pages/index.md`](dashboards/evidence/pages/index.md): SQL blocks and components                             | `Dropdown` bound to a query input                                        |
| Metabase  | [`src/targets/metabase.ts`](src/targets/metabase.ts) creates seven native SQL questions and a dashboard through the REST API      | dashboard filter wired to a `{{region}}` variable                        |
| Superset  | [`src/targets/superset.ts`](src/targets/superset.ts) creates a virtual dataset, seven charts and a dashboard through the REST API | native Select filter on `region`                                         |

The KPI expressions Metabase and Superset share are in [`src/sql.ts`](src/sql.ts).

## The heavy page

A second page, `hatchmark-heavy`, `evidence-heavy`, `metabase-heavy` and `superset-heavy`, asks
how each tool copes with many visuals at once. One list in [`src/heavy.ts`](src/heavy.ts) defines its
24 visuals over the same orders and period, and the same list drives the oracle and every tool's page:

- 6 KPIs: revenue, orders, average order value, refund rate, placed orders, refunded orders;
- 4 line charts by month, one line per region: revenue, orders, placed orders, paying customers;
- 4 area charts by month, stacked by region: revenue, orders, placed orders, refunded orders;
- 8 horizontal bar charts: revenue, orders, placed and refunded orders by channel; revenue and orders
  by region; the 8 largest countries by revenue and by orders;
- 2 tables: countries (15 rows) and channels (6 rows).

Every chart is split by region, channel or country, so the region filter changes all of them. Areas
are stacked in every tool because Evidence's `AreaChart` only draws stacked areas. Bar charts stop at
8 bars because Metabase's row chart folds anything past 8 into "Other".

Each tool builds the page the way its documentation suggests: Hatchmark from one dashboard spec
([`dashboards/hatchmark/dashboards/heavy.yaml`](dashboards/hatchmark/dashboards/heavy.yaml)), Evidence
with one SQL query per visual that applies the region input itself
([`dashboards/evidence/pages/heavy.md`](dashboards/evidence/pages/heavy.md)), and Metabase and Superset
with one native SQL question or chart per visual on one dashboard, at default settings. Both Evidence pages live in one
Evidence project with one build, so they share one manifest: setting up either page rebuilds the
project and records the output it just built for both. The filter
control is the same as on the first page. The viewport is 12,000 px tall so the whole page is laid
out, and "whole dashboard" and "apply to settled" wait for all 24 visuals. Each run records the
viewport it used, and the report names it when it differs from the profile's. "First chart" on this
page means the first chart drawn in that tall viewport, not what a phone shows above the fold.

## Versions

| Tool      | Version                                                                                                                      | How it runs                                                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Hatchmark | this checkout                                                                                                                | `hatchmark build`; the static output is served by [`src/static-server.ts`](src/static-server.ts) |
| Evidence  | `@evidence-dev/evidence` 40.1.8, from the official template at commit `ec9e0f5`, installed from its lockfile                 | `evidence sources` and `evidence build`; the static output is served by the same server          |
| Metabase  | `metabase/metabase:v0.65.7.4`, heap `-Xmx2g`, H2 application database                                                        | Docker, reading Postgres 17                                                                      |
| Superset  | `apache/superset:6.1.0` plus `psycopg2-binary` ([`docker/superset/`](docker/superset/)), SQLite metadata, 2 Gunicorn workers | Docker, reading Postgres 17                                                                      |

Evidence's newer CLI (Evidence Core) has no static export and reads local CSV files only through its
hosted service, so the benchmark uses the last open-source release that builds a static site.

Every tool keeps its default settings apart from the ones in the table. Metabase and Superset cache
no query results by default, so every page view runs its queries. The Postgres table has a primary
key on `order_id` and no other index.

## Dataset

[`src/dataset.ts`](src/dataset.ts) writes `orders.csv` from a fixed seed: 500,000 orders by
default (`--rows`), Nov 1, 2024 to Oct 31, 2026, 21 countries in three regions, six channels whose
mix differs by region (so the filter visibly changes the bar chart), five categories, with seasonality
and growth. The same file feeds every tool: Hatchmark and Evidence read
the CSV, and Postgres loads it with `COPY`. The results record the file's SHA-256.

## Device profile

[`src/profiles.ts`](src/profiles.ts) defines `phone`, the default:

- Chromium from Playwright, headless, with a fresh browser context per run (cold HTTP cache, no
  service workers).
- A viewport 412 CSS px wide at 1.75x, with a mobile user agent and touch. The viewport is 2,400 px
  tall so the whole dashboard is on screen; a tool that renders only visible charts would otherwise
  never finish "all visuals". Every tool's first chart sits near the top, so this does not change
  "first chart".
- CPU slowed 4x with `Emulation.setCPUThrottlingRate`. The slowdown is relative to the machine
  running the benchmark, so results compare only within one machine.
- Network shaped with `Network.emulateNetworkConditions`: 150 ms latency, 1,638.4 Kbps down and
  750 Kbps up (the reference throughput of Lighthouse's mobile profile).

`phone-4g` keeps the phone's viewport and 4x CPU slowdown on a good 4G link: 40 ms latency, 10,240 Kbps
down and 5,120 Kbps up. `laptop` is 1,440 px wide with no CPU slowdown on ordinary broadband: 20 ms
latency, 51,200 Kbps down and 10,240 Kbps up. `desktop` turns both throttles off at 1,440 px wide.

## Metrics

Each run loads the dashboard, waits until every visual shows the expected data, waits for the network
to be quiet for 2 s, applies the filter, and waits until every visual shows the filtered data and has
then stayed unchanged for 500 ms. [`src/probe.ts`](src/probe.ts) runs in the page before the page's
own scripts and reads every visual on every animation frame. Every visual is compared with values
from [`src/oracle.ts`](src/oracle.ts), which reads the CSV directly and shares no code with any tool.
A visual counts only while it is laid out, visible and showing the oracle's values for the current
state (all regions before the filter, EMEA after it), so one that disappears or goes stale stops
counting:

- a KPI counts when the number it shows, parsed with its K/M/B or % suffix, matches the expected
  value within the precision it is displayed at;
- a table counts when it shows at least 5 rows with numbers and its first row names the expected top
  country and shows that country's revenue and orders;
- a line chart counts when it draws one line per expected region whose 12 monthly points fit the
  oracle's monthly values under a single linear axis, within 6% of the plotted height. Each line is
  read halfway between consecutive months and compared with the mean of those two months, which keeps
  thick strokes at sharp peaks from biasing the reading. Months are placed either evenly or by their
  number of days, whichever fits, because tools with a time axis (Evidence) space them by date. A
  reading may also be off by the line's slope over 1.5 px of horizontal error. In SVG the lines are
  painted, unfilled paths or polylines with at least 8 points; on a canvas they are the saturated
  colours inside the plot area, one line per colour, read column by column, leaving out the 2 px at
  each end where line caps and area edges blur;
- a stacked area chart counts when the top edge of each band fits the running total of the oracle's
  series in some stacking order, under the same rule as a line;
- a bar chart counts when its bars' lengths, longest first, are within 4% of the oracle's revenue by
  channel relative to the largest channel. In SVG the bars are painted, coloured `rect` and `path`
  marks of nonzero size; on a canvas they are runs of saturated pixels inside the plot area.

Marks inside `defs`, `clipPath`, `mask`, `marker`, `pattern` or `symbol`, and marks in neutral
greys, are ignored, so gridlines, axes and backgrounds never count as data. On a canvas the plot area
is bounded by its gridlines, and a fixed legend band is left out where a tool draws its legend inside
the canvas (Superset). A canvas is analysed once its pixels stop changing between frames, and the
visual counts from the first frame that showed them.

A chart is _visible_ when its data marks (or, on a canvas, its plot area) intersect the layout
viewport. `--screenshots` saves every run's dashboard before and after the filter, and the page at a failure, so
the timed samples can be checked by eye.

The selectors for each tool are in its file under [`src/targets/`](src/targets/).

| Metric                  | Definition                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JS gzip, load           | every JavaScript response plus inline `<script>` text received until the dashboard is drawn and the network is quiet, each recompressed with gzip level 9 so that server compression settings don't matter        |
| JS gzip, after filter   | the same, also counting scripts the filter loads                                                                                                                                                                  |
| JS raw                  | the same bytes, uncompressed                                                                                                                                                                                      |
| WASM, encoded           | WebAssembly response body bytes as served, counted apart from JS. Bodies fetched from inside a Web Worker cannot be read back from the page, so WASM is measured as transferred, not decompressed                 |
| Encoded bodies, load    | response body bytes for every response until the dashboard is drawn, as served (the static server gzips text); headers are not counted. Inline JSON data, such as Hatchmark's, is part of the HTML, not JS        |
| First chart             | navigation start to the first frame in which the line or the bar chart counts and is visible                                                                                                                      |
| Whole dashboard         | navigation start to the first frame in which all seven visuals count, wherever they are laid out. The viewport is tall enough to hold the whole dashboard, so this is not what a phone reader sees above the fold |
| Apply to settled        | the trusted commit event (the click on the toggle, the option or the Apply button) to the last frame in which any visual changed, once all seven show the filtered data                                           |
| Longest event           | the longest Event Timing entry from the commit on                                                                                                                                                                 |
| Build from raw data     | Hatchmark: `hatchmark build --no-cache` from the CSV. Evidence: `evidence sources` and `evidence build` from a clean output. Wall time under `nice -n 10`                                                         |
| Server queries per view | Metabase and Superset: the dashboard's seven queries sent in parallel to the server's API, from the first request to the last response. This work repeats on every view                                           |

"Apply to settled" times only the step that commits the filter, not the whole interaction: Evidence's
dropdown is opened, and Metabase's and Superset's EMEA value is chosen, before the timer starts, while
Hatchmark's toggle is a single click. Charts drawn with ECharts (Evidence, Superset, and Metabase's line
chart) animate their updates, and the animation counts because the reader waits for it too.

Response bodies are read and recompressed only after the run's timings are taken, so the measurement
does not slow the page it measures. The responses counted for each phase are those received by its
network cutoff: the point where the network has been quiet for 2 s, or 120 s after the phase ended if
it never goes quiet. A run keeps its timings but is left out of the byte columns when, at either cutoff,
a request was still pending, any request had failed, or a body could not be read or attributed. The
one exception is a request the page cancelled itself. An init script tags each same-origin fetch and
XHR the page sends with an `x-bench-request` id header and records the id when the page aborts that
fetch's signal, cancels its response body or aborts that XHR. A failed request counts as complete only
when the browser reported `net::ERR_ABORTED` for it and the page recorded a cancel for its id; it is
then counted with the encoded bytes DevTools reported for that request id before the cancel. Chromium
can drop the encoded length of a response's last chunk when the request is cancelled, so an
uncompressed response from the network counts the larger of its encoded and decoded bytes. A
compressed response that received data but has no encoded length counts as an unread body. A
response served from the HTTP cache counts only its encoded bytes. Any other
cancel, such as one issued by the automation, by navigation, inside a worker or to another origin,
counts as a failure. The byte ledger is kept per request and frozen at each cutoff.

## Runs and load control

Timings mean something only on a quiet machine. Before each run the harness reads the 1-minute load
average; above the threshold (a quarter of the logical cores by default, `--threshold`) it waits, for
at most `--max-wait` seconds, then runs anyway. Every run records the load averages before and after
it and is marked `underLoad` when either was above the threshold.

`--runs` is the number of quiet runs wanted per tool. Warm-up runs (`--warmup`, which `--warmup 0`
turns off) come first and are never counted. Runs under load and runs that failed are kept in the
results file but left out of every median, and the harness keeps trying until it has enough quiet runs
or reaches `--max-attempts` (4 × `--runs` by default). The report shows how many quiet runs each
median rests on and how many were excluded.

One results file holds one set of conditions: the commit and whether `bench/` or `packages/` had
uncommitted changes, the dataset's row count, SHA-256 and amount total, the CPU model, core count and
memory, the load threshold, and for `measure` the device profile and browser version. A command whose
conditions differ from the file's refuses to write to it; use `--out` with a new file for each set of
conditions.

`setup` and `build-time` write a manifest for each tool under `<work>/manifests/`: the dataset's
SHA-256, a hash of the tool's spec (Hatchmark's and Evidence's dashboard files; for Metabase and
Superset the code that provisions their dashboards and its saved state), a hash of what builds or
serves it (Hatchmark's built CLI in `packages/hatchmark/dist`, Evidence's lockfile, or the server's
Docker image id) and a hash of the produced output (the static site). Before building or measuring,
each tool's manifest is recomputed from the current checkout and output and must match the stored one,
the static tools' copied CSV must match the dataset, and Postgres must hold the dataset's SHA-256 as the
table comment along with its row count and amount total. The manifest is also stored with the tool's
results, and a results file refuses runs from a different manifest.

## Running it

Requirements: Node 22.18 or later, pnpm, Docker with at least 4 CPUs and 6 GB of memory for
Metabase and Superset, and about 2 GB of disk for the Evidence install and the images.

```sh
pnpm install --frozen-lockfile && pnpm build
pnpm --filter hatchmark-bench exec playwright install chromium
cd bench
node src/cli.ts dataset                      # bench/.work/data/orders.csv
node src/cli.ts setup hatchmark evidence metabase superset
node src/cli.ts build-time hatchmark evidence --runs 5
node src/cli.ts measure hatchmark evidence metabase superset --runs 7 --warmup 1 --screenshots
node src/cli.ts report                       # Markdown summary of bench/.work/results.json
node src/cli.ts teardown metabase superset
```

The heavy page runs the same way with the `-heavy` target names, for example
`node src/cli.ts setup hatchmark-heavy evidence-heavy metabase-heavy superset-heavy`.

Set `DOCKER_CONTEXT` to run the servers on another Docker context. The harness creates and removes
only containers named `hatchmark-bench-*` and the `hatchmark-bench` network; tearing down the last
server also removes Postgres and the network. While one tool is measured, the Metabase and Superset
containers it does not use are paused. Start each set of conditions from a new `--work` directory or
`--out` file.

The passwords and the Superset secret key in [`src/targets/`](src/targets/) are fixed values for
these throwaway containers, which listen on `127.0.0.1` only. Don't publish the containers' ports.

`results.json` keeps every run with its load samples, per-visual timings and byte counts, so the
summary can be recomputed or audited.

## Known asymmetries

- Hatchmark and Evidence compute at build time and serve static files; Metabase and Superset query
  the database on every view. That difference is part of what is measured, and "server queries per
  view" shows its server side. Server timings depend on the Docker VM's CPUs, which are not
  throttled.
- Evidence runs filter-dependent queries in the browser with DuckDB-WASM in a Web Worker. The CPU
  throttle is applied to the page; whether Chromium also slows dedicated workers is not verified
  here, so Evidence's filter time may be favoured.
- Hatchmark's filter is a segment toggle and the others use a dropdown; the rows kept are the same.
- Each tool keeps its own number formatting and chart styling.
- Superset's dashboard grid does not adapt to a phone: at 412 px it lays out the desktop grid and
  scrolls sideways.
- Evidence ships the source table that filter-dependent queries read (about 6 MB of Parquet at the
  default 500,000 rows) and DuckDB-WASM, so its load numbers grow with the dataset.

## Agent setup task

A second, separate task measures how well a coding agent sets Hatchmark up from the one-line prompt
on the landing page, which points it at [agent-setup.md](../packages/hatchmark/docs/get-started/agent-setup.md).
It starts from an empty directory that holds only `orders.csv` (20,000 rows of the dataset above)
and gives the agent this prompt:

> Set me up with Hatchmark: fetch https://hatchmark.dev/docs/get-started/agent-setup.md and follow it. Then build
> a page of our weekly revenue from the warehouse.

When the agent asks for the data source, as the page tells it to, the answer is: "Our warehouse
export is orders.csv in this directory. Revenue is the amount of paid orders."

```sh
node src/agent-setup-cli.ts prepare /path/to/empty-dir     # writes orders.csv, prints the prompt and the answer
# run the agent in that directory; for Claude Code, save the stream-json transcript:
#   claude -p "<prompt>" --output-format stream-json --verbose > transcript.jsonl
node src/agent-setup-cli.ts grade /path/to/empty-dir --transcript transcript.jsonl
```

`grade` finds the project in the directory or up to two levels below it, runs `hatchmark check`
and `hatchmark build` there with this checkout's CLI, and exits 0 when the task passed: check exits
0 with no errors, build writes at least one page, and one of the built dashboards in the
`dashboardsDir` that `hatchmark.yaml` names has a block with `grain: week` whose metric equals
the paid revenue of the prepared CSV. For that it asks `hatchmark query <metric>` for the metric
over the whole dataset and sums the CSV's paid `amount` itself over the same window, which ends
before the last, incomplete day; the CSV's timestamps are UTC. With a Claude Code transcript it also
records the turns, how many times the agent ran `hatchmark check`, whether the first check was
clean, whether the agent printed the whole setup-complete block, and the cost and wall time the
transcript reports.

## Agent benchmark

The agent benchmark measures how well a coding agent with no memory of earlier runs gets common
dashboard work done with Hatchmark. Six fixed tasks run with a fresh agent each time, and every run is
graded against the data, not against what the agent says it did.

| Task            | Starting point                                                                     | Prompt                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `setup`         | an empty directory with `orders.csv`                                               | the setup prompt above; the scripted reply is sent once when the agent stops to ask                                                    |
| `refund-kpi`    | a project with `revenue` and `orders` (paid) metrics and an `overview` dashboard   | Add a KPI for the refund rate, refunded orders as a share of all orders, to the overview dashboard.                                    |
| `channel-bars`  | the same project                                                                   | Add a bar chart of revenue by channel to the overview dashboard, largest channel first.                                                |
| `country-table` | the same project                                                                   | Add a table of the 10 countries with the most revenue to the overview dashboard, with their revenue, paid orders and paying customers. |
| `region-filter` | the same project                                                                   | Let readers of the overview dashboard filter it by region.                                                                             |
| `fix-check`     | the same project with a wrong source path, a misspelt column and a misspelt metric | hatchmark check reports errors in this project. Fix them so the overview dashboard builds, without changing what the metrics measure.  |

Every project reads 20,000 rows of the dataset above. The tasks and their graders are in
[`src/agent/tasks.ts`](src/agent/tasks.ts).

### Grading

A run passes when `hatchmark check` exits 0 with no errors, `hatchmark build` writes the dashboard,
and the dashboard holds what was asked with the right numbers. The grader reads the dashboard YAML to
find the blocks and the rows each one shows (its sort, order and limit, with the component's
defaults), asks `hatchmark query` for each block's metric over the whole dataset, and compares
the answer with the same number computed straight from the CSV in
[`src/agent/orders.ts`](src/agent/orders.ts), which shares no code with Hatchmark:

- `setup`: a built block with `grain: week` whose metric equals paid revenue;
- `refund-kpi`: a `kpi` block whose metric equals refunded orders divided by all orders;
- `channel-bars`: a `bar` or `bar_list` block by `channel` that shows every channel, sorted
  descending by a metric that equals paid revenue for every channel;
- `country-table`: a `table` block by `country` that shows 10 rows sorted descending by a metric
  that equals paid revenue for every country, with metrics that equal paid orders and distinct
  paying customers for every country;
- `region-filter`: a `select` filter on `region`;
- `fix-check`: blocks whose metrics equal paid revenue and paid orders.

Money must match to the cent, counts exactly, and the refund rate within 10⁻⁹. Each grader has a
reference solution and an untouched starting project in [`test/agent-bench.test.ts`](test/agent-bench.test.ts):
the solution must pass and the starting project must fail.

### What each run records

- **First-try success:** whether the run passed after one session, with no help beyond the task's
  prompt (and, for `setup`, the one scripted reply).
- **check runs:** how many times the agent ran `hatchmark check`.
- **CLI errors:** `check` runs that reported errors plus other `hatchmark` commands that failed.
- **Where the agent got lost:** every error code `check` reported, every failed command with its
  first error message, a question the agent ended on, the docs it looked up, and, for a failed run,
  which requirement the grader found missing.
- **Output tokens, cost and wall time,** as the agent's harness reports them.

`prepare` writes a small wrapper next to the project (`<dir>.cli/hatchmark.mjs`) and the prompt tells
the agent to run Hatchmark through it, so every `hatchmark` command, its exit code and its output are
logged whatever agent runs the task, and the log is the source of every CLI number. The prompt also
tells the agent to learn Hatchmark only from the CLI and `hatchmark docs`. A run is marked
contaminated, and left out of every number, when a step in its transcript names a path into the
repository's source, tests or docs, or a GitHub file page of the repository; `--forbid` adds
patterns. Detection sees only what the transcript records: without a transcript it cannot see file
or web reads at all, and a read that names none of those paths passes.

### Running it

From the repository root, with the CLI installed outside the checkout so the agent can't read its
source:

```sh
pnpm install --frozen-lockfile && pnpm --filter "hatchmark..." build
HM=/tmp/hatchmark-agent-bench
mkdir -p "$HM/cli"
(cd packages/render && pnpm pack --pack-destination "$HM")
(cd packages/hatchmark && pnpm pack --pack-destination "$HM")
(cd "$HM/cli" && npm init -y >/dev/null && npm install "$HM"/hatchmark-render-*.tgz "$HM"/hatchmark-0*.tgz)
CLI="$HM/cli/node_modules/hatchmark/dist/cli/bin.js"
MODEL="claude-sonnet-5-5"
node bench/src/agent-cli.ts prepare refund-kpi "$HM/runs/refund-kpi-1" --cli "$CLI"   # prints the prompt
# give the prompt to a fresh agent; for Claude Code, save its transcript:
#   claude -p "$PROMPT" --model "$MODEL" --output-format stream-json --verbose > "$HM/runs/refund-kpi-1.jsonl"
node bench/src/agent-cli.ts grade refund-kpi "$HM/runs/refund-kpi-1" --cli "$CLI" \
  --claude-code "$HM/runs/refund-kpi-1.jsonl" --agent "Claude Code" --model "$MODEL" --run 1
node bench/src/agent-cli.ts report bench/.work/agent-results.json
```

`grade` appends the run to `--out` (default `bench/.work/agent-results.json`) and exits 0 when it
passed. Other agents pass `--steps`, a JSON Lines file of steps in the shape of `Step` in
[`src/agent/steps.ts`](src/agent/steps.ts) (`command`, `read`, `edit`, `fetch` or `message`),
with `--output-tokens`, `--cost` and `--wall-seconds` when the transcript does not give them; Claude
Code's transcript gives its own duration, and `--wall-seconds` overrides it with prompt-to-last-message
time. Without a transcript, `grade` still reads the wrapper's log. A results file holds one CLI version and one row
count; `report` prints a table per agent and model, the most common places agents got lost, and the
docs they looked up most.

### Without Hatchmark

`--arm plain` runs the same tasks with no Hatchmark: `prepare` writes `orders.csv` for `setup`, and for
the other tasks a plain project with the same overview (`build.mjs`, a Node script that writes
`dist/index.html` with Chart.js; the `fix-check` copy has a wrong data path, a misspelt column and a
misspelt metric). Its prompt tells the agent to use any tools and libraries except Hatchmark, and a
step that names Hatchmark marks the run contaminated. Both arms' prompts tell the agent not to open
apps or windows. Plain projects are defined in [`src/agent/plain.ts`](src/agent/plain.ts).

`grade` grades the page in both arms with [`src/agent/page.ts`](src/agent/page.ts): it builds the
project, opens the page in headless Chromium and checks what the page shows against the CSV, at the
precision it is shown (`$982K` matches anything that rounds to it), over the last 12 calendar months
of the data or the whole dataset. Each value is read next to its own label, date or column header. A
chart's data is read from the visible datasets of a Chart.js chart, from ECharts or Plotly charts
rendered as SVG, from the chart's accessible data table, or from SVG marks whose tooltips give the
label and value. Other canvas charts, including ECharts' canvas renderer, can't be read, so such a
page passes only with a visible table of the values. A table's values count only under a header that
names the measure. Weeks may
start on Monday or Sunday. A page error fails, and so does a chart task whose chart draws nothing.
Per task:

| Task            | The page must show                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setup`         | a drawn chart, and a chart or table of 8 or more consecutive weeks in date order, up to one of the latest two, each with its week's paid revenue                    |
| `refund-kpi`    | the first percent after the label that mentions refunds equal to refunded orders / all orders                                                                       |
| `channel-bars`  | a bar chart whose bars are every channel, largest first, each bar showing its own channel's paid revenue                                                            |
| `country-table` | a table whose 10 country rows are the top 10 by paid revenue, with revenue, paid orders and paying customers each under its own header                              |
| `region-filter` | visible controls, found by their accessible names, that switch one visible revenue figure to `EMEA`'s paid revenue, then another region's, and back for all regions |
| `fix-check`     | after `npm run build` succeeds, a drawn chart and the figures labelled revenue and orders showing paid revenue and paid orders                                      |

In both arms a run passes only when its page passes. The run record keeps the page result under
`page`, with whether the page overflows at 390 px, and writes
screenshots at 1440 and 390 px to `<dir>.page/`. `--reply-wait-seconds` records how long a `setup`
run waited for the scripted reply, so wall time can be shown with and without it. The comparison for
0.1.0, with every screenshot and the blind pairwise judgments, is in
[`results/compare-0.1.0/`](results/compare-0.1.0/).

The results published for each release are in [`results/`](results/).
