# Metrics (metrics/<name>.yaml)

A metric is one number Hatchmark can compute for any period and any group: revenue, orders, refund
rate. Each lives in its own file, and the file name is its name: `metrics/refund_rate.yaml` is
`refund_rate`. Dashboards refer to metrics by name, so a metric means the same on every page.
`hatchmark schema metric` prints the JSON Schema.

```yaml
label: Revenue
description: Paid order amounts in USD, before refunds.
type: aggregate
table: orders
aggregate: sum
column: amount
filters:
  - column: status
    op: eq
    value: paid
time: ordered_at
format:
  type: currency
  compact: true
better: up
```

## Common fields

| Field         | Type                                                 | Required | Description                                                                                                        |
| ------------- | ---------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `type`        | `aggregate`, `ratio`, `sql`, `formula`, `per_entity` | yes      | How the number is computed. See below.                                                                             |
| `label`       | string                                               | yes      | The name on the page, such as `Net revenue`.                                                                       |
| `description` | string                                               | no       | One sentence on what is counted. The KPI tooltip, and searchable over MCP.                                         |
| `format`      | object                                               | yes      | How values are shown. See [Format](#format).                                                                       |
| `better`      | `up`, `down`, `neutral`                              | yes      | Which direction of change is good. Colours KPI changes and [waterfall steps](../components/waterfall.md#behavior). |
| `targets`     | list                                                 | no       | Goals that blocks can show. See [Targets](#targets).                                                               |
| `tests`       | list                                                 | no       | Pinned values for `hatchmark test`. See [Tests](#tests).                                                           |

Metric names are lowercase snake_case.

## aggregate

Aggregates one column of a source, after optional filters.

| Field       | Type                                                            | Default  | Description                                                                                                                                               |
| ----------- | --------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `table`     | source name                                                     | required | A source from `hatchmark.yaml`.                                                                                                                           |
| `aggregate` | `sum`, `count`, `count_distinct`, `avg`, `min`, `max`, `median` | required | How rows combine.                                                                                                                                         |
| `column`    | column                                                          | none     | Required except for `count`, which counts rows, or non-null values with a column.                                                                         |
| `value`     | row expression                                                  | none     | Aggregate an expression instead of a column, such as `price * quantity`.                                                                                  |
| `filters`   | list                                                            | none     | Rows to keep. See [Filters](#filters).                                                                                                                    |
| `segments`  | segment names                                                   | none     | Segments always applied.                                                                                                                                  |
| `time`      | column                                                          | none     | The date or timestamp that places a row in time. Set it on almost every metric.                                                                           |
| `over_time` | `sum`, `last`, `first`, `avg`, `min`, `max`                     | `sum`    | `sum` adds rows over each period; the others make the metric point-in-time and read a [snapshot table](numbers.md#snapshots).                             |
| `entity`    | column                                                          | none     | With `last` or `first`: the key each row describes. Each entity's latest row carries forward.                                                             |
| `active`    | `{ from, to, ends }`                                            | none     | Point-in-time: a row counts at every instant from `from` until `to` (null: never stops). Replaces `time`. `ends` is `inclusive` (default) or `exclusive`. |
| `trailing`  | `{ days }` or `{ months }`                                      | none     | Point-in-time: at each instant, aggregate the rows of this length before it.                                                                              |
| `scale`     | number                                                          | none     | A constant multiplier after aggregation, such as `0.01` or `12`.                                                                                          |

Only `sum` and `count` add up across groups, so only they can show a percent of total (HM4001).

## ratio

Divides two other metrics: `numerator / denominator`. A ratio has no `table`, `filters` or `time`
of its own and may read two sources. Both sides need a `time` column, or neither.

```yaml
label: Refund rate
description: Refunded orders as a share of placed orders.
type: ratio
numerator: refunded_orders
denominator: placed_orders
format:
  type: percent
  decimals: 1
better: down
```

- Totals divide the two totals, never average the rows' ratios.
- A division by zero or by an empty value is empty, shown as `—`.
- A percent metric holds a fraction (0.059 shows as 5.9%), so its change is in percentage points.

## sql

One SQL aggregate expression over one source, for a number no aggregate expresses.

```yaml
label: Net revenue
type: sql
table: orders
sql: |
  sum(amount)
    - sum(refund_amount)
additive: true
time: ordered_at
format:
  type: currency
better: up
```

| Field                         | Type        | Default  | Description                                                        |
| ----------------------------- | ----------- | -------- | ------------------------------------------------------------------ |
| `table`                       | source name | required | The source the expression reads.                                   |
| `sql`                         | string      | required | One aggregate expression. A YAML block scalar spans several lines. |
| `additive`                    | boolean     | required | `true` only if summing over groups gives the metric over all rows. |
| `filters`, `segments`, `time` |             |          | As for [aggregate](#aggregate).                                    |

- A group with no rows shows what the SQL gives over no rows, such as 99 for
  `coalesce(sum(amount), 99)`. An additive metric whose SQL gives null there shows 0.
- Build warns when a table's rows don't add up to its total (HM4003).
- `$hm_p` is reserved for Hatchmark's parameters, anywhere in `sql` (HM3005).
- `sql` is one expression, so check stops a `;`, a `)` without its `(`, an unclosed quote or
  comment, and a `--` comment on the last line (HM3005).
- `sql` reads only the project's sources, through the table it names. A function that opens a
  file, URL or database, such as `read_csv`, `postgres_scan` or `sqlite_scan`, stops the build
  (HM2015), even for a source's own file; add that data to `sources` instead.

## formula

Arithmetic over other metrics: `+ - * /`, parentheses, numbers, `coalesce`, `min`, `max` and `abs`.

```yaml
label: Contracted ARR
type: formula
expr: subscription_arr + credit_run_rate * 0.6
format:
  type: currency
  compact: true
better: up
```

A formula is computed after its metrics are aggregated, in the block's scope: each metric is
aggregated over the same window, filters, segments, picks and groups, then the formula combines
the results. It works wherever a metric does: KPIs with comparison and target, series, tables,
custom ranges, `hatchmark test` and `hatchmark query`.

- **Totals and Other** combine the metrics' totals, never sum the rows' results: `revenue - refunds`
  in a total row is total revenue minus total refunds, and `a + 1000` adds 1,000 once.
- **Empty values.** A division by zero is empty, and so is any arithmetic with an empty value,
  including `min`, `max` and `abs`. `coalesce(a, b, ...)` gives its first non-empty argument, so
  `coalesce(refunds, 0)` opts in to zero. A group with no rows reads each metric as it would on
  its own: 0 for sums and counts, empty for averages.
- **Different sources.** Metrics may read different sources; rows match on equal group values,
  null included. Every dashboard filter and segment must apply to every source (HM2013). In a
  group only the other source has, a sum or count reads 0; a distinct count, an average or a
  point-in-time metric has no value there, so use `coalesce` to read it as 0.
- **Time.** All metrics in a formula are timed or none is (HM2012), and flow and point-in-time
  metrics don't mix (HM4009). Each metric places its rows in time by its own `time` column, at the
  block's grain, so a DATE column and a timestamp column bucket together. The formula is complete
  through its laggiest metric, as a ratio is: when one source's newest row is older, every metric
  of the formula reads only up to it.
- **Numbers.** `+`, `-`, `*`, `abs`, `min`, `max` and `coalesce` work exactly on the decimals the
  values spell, as SQL does for DECIMAL, and the result is rounded once: `0.1 + 0.2` is 0.3, and
  `(a + 0.00001) - a` is 0.00001 however large `a` is. `/` divides as DuckDB does.
- A formula can't refer back to itself through other metrics (HM2004), and can't set `filters`;
  filter its metrics.

## per_entity

Compares each entity at two instants, such as an account's ARR now and a year ago, then aggregates.
Use it for retention: ARR kept from accounts that had ARR a year ago.

```yaml
label: Retained ARR
type: per_entity
of: arr
key: account_id
prior: { months: 12 }
where: prior > 0
expr: least(current, prior)
format:
  type: currency
better: up
```

| Field       | Type                       | Default      | Description                                                              |
| ----------- | -------------------------- | ------------ | ------------------------------------------------------------------------ |
| `of`        | metric name                | required     | A point-in-time sum or count, evaluated per entity.                      |
| `key`       | column                     | required     | The entity column in that metric's source.                               |
| `prior`     | `{ days }` or `{ months }` | required     | How long before each instant the prior value is read.                    |
| `where`     | condition                  | every entity | Which entities count, over `current` and `prior`.                        |
| `expr`      | expression                 | `current`    | Combines one entity's two values. A missing value is 0.                  |
| `aggregate` | `sum`, `count`             | `sum`        | Sum `expr`, or count the entities that pass `where`.                     |
| `group_at`  | `current`, `prior`         | `current`    | Which instant gives an entity its group when a block splits by a column. |

## Filters

A filter keeps the rows whose column matches. All filters of a metric must match.

| `op`                                  | Other fields                 | Example                                                                 |
| ------------------------------------- | ---------------------------- | ----------------------------------------------------------------------- |
| `eq`, `neq`, `gt`, `gte`, `lt`, `lte` | `value`                      | `{ column: status, op: eq, value: paid }`                               |
| `in`, `not_in`                        | `values`                     | `{ column: channel, op: in, values: [Email, Social] }`                  |
| `between`                             | `from`, `to`, both inclusive | `{ column: ordered_at, op: between, from: 2026-01-01, to: 2026-03-31 }` |
| `is_null`, `not_null`                 | none                         | `{ column: coupon, op: not_null }`                                      |

`neq` and `not_in` keep rows whose column is empty, and `is_null` matches only those; the other
operators never match an empty value. Dates
are `YYYY-MM-DD` and match the whole local day. [numbers.md](numbers.md#filters) has the exact rules.

## Format

| `type`     | Options                           | Shows                          |
| ---------- | --------------------------------- | ------------------------------ |
| `number`   | `decimals` (0–6), `compact`       | `2,784`, or `2.78K` compact    |
| `currency` | `decimals`, `compact`, `currency` | `$92.49`, or `$257K` compact   |
| `percent`  | `decimals`                        | `5.9%` from the fraction 0.059 |

- `currency` overrides the project's currency.
- KPIs switch to compact notation on their own: currency at 100,000, plain numbers at 1,000,000.
  Tables show the full value unless `compact: true`.
- A compact value is rounded only when it shows a unit such as K or Mio.; otherwise the full value
  is shown. A value can round up into a unit: 999,500 is `1 Mio. $` in de-DE.
- When an exact value is too long for a chart, bar charts leave out inline values and a donut puts
  its total in the key. Tooltips keep the value.

## Targets

A target is a goal set once in the metric file. A `kpi`, `line`, `area` or `bar` block shows it
with `target: <id>`.

```yaml
targets:
  - id: plan
    label: FY2027 plan
    grain: month
    table: revenue_plan
    date: month
    value: amount
  - id: goal
    label: $12M ARR
    grain: month
    values:
      "2026-12-01": 7400000
      "2027-12-01": 12000000
    path: compound
```

| Field           | Type                 | Default               | Description                                                          |
| --------------- | -------------------- | --------------------- | -------------------------------------------------------------------- |
| `id`            | snake_case           | required              | What a block's `target` names.                                       |
| `label`         | string               | the id                | Shown next to the target.                                            |
| `grain`         | `day` … `year`       | required              | The grain the values are set at, from the project `anchors`.         |
| `values`        | date → number        | none                  | Inline values by bucket start date. Use `values` or `table`.         |
| `table`         | file source          | none                  | A source with `date` and `value` columns. Rows of one bucket add up. |
| `date`, `value` | column               | required with `table` | Each bucket's start, and its value.                                  |
| `prorate`       | `days`, `none`       | `days`                | Flow metrics: split a target bucket across finer buckets by days.    |
| `path`          | `linear`, `compound` | `linear`              | Point-in-time metrics: how the target moves between values.          |
| `segments`      | segment names        | none                  | The segments the target was set for.                                 |

A date inside a bucket counts for that bucket. A bucket whose rows are all empty has no value; an
explicit 0 is 0. A lookup source as `table` isn't evaluated yet (HM4023).

### Flow targets

Sums and counts over a period. Targets are amounts per bucket.

- A coarser bucket sums the target buckets inside it, and needs all of them: a quarter needs three
  months.
- A finer or crossing bucket gets a share by days: a week of January gets 7/31 of January (HM4022).
  `prorate: none` hides the target at finer grains.
- A KPI or category bar reads the target over its window's period, and only when every target bucket
  it touches has a value (HM4020). The period is the whole bucket of a to-date range, the window for
  `last N` ranges, and the range as written otherwise.
- While a period runs, the target carries a pace: the target times the share of the period elapsed,
  in local time. A month-to-date KPI on November 26 at 2 p.m. compares with 25.58 of 30 days.
- A metric that doesn't add up over time (an average, a ratio) has a target only at its own grain,
  and no pace.

### Point-in-time targets

Balances such as ARR. Targets are values at the end of each bucket.

- Between two values the target moves in a straight line (`linear`) or by a constant growth factor
  (`compound`, which needs both values positive).
- There is no target before the first value's bucket end or after the last one's.
- A bucket reads the target at its end, a bucket cut by the horizon at the horizon, and a KPI at its
  window's end. There is no pace.

### Filters and segments

- A table target follows select filters and segments when its table has their columns, and splits
  by a block's `by` or `split` column when it has that column.
- Otherwise the block shows the target for the whole metric, or hides it and says why when a filter
  or segment keeps only some rows (HM4021).
- A target that lists `segments` is shown only while exactly those segments are on.

## Tests

`tests` pins values, so `hatchmark test` fails when the data or the definition changes them. Each
test reads the metric through the same queries as a dashboard.

```yaml
tests:
  - name: October revenue
    window: [2026-10-01, 2026-10-31]
    expect: 42420.42
  - window: [2026-10-01, 2026-10-31]
    where:
      - column: region
        op: eq
        value: West
    expect: 9490.92
  - window: [2026-10-01, 2026-10-31]
    by: region
    expect: { South: 16101.04, West: 9490.92 }
```

| Field       | Type                      | Description                                                          |
| ----------- | ------------------------- | -------------------------------------------------------------------- |
| `window`    | two dates                 | Flow metrics: an inclusive pair of local dates.                      |
| `at`        | date                      | Point-in-time metrics: the value at the end of that day.             |
| `expect`    | number, or group → number | The value in the metric's units, unformatted. A map with `by`.       |
| `where`     | [filters](#filters)       | Added to the metric's own, and to every metric a ratio reads.        |
| `segments`  | segment names             | Applied as well.                                                     |
| `by`        | column                    | Check groups; groups not listed aren't checked. Empty is `(empty)`.  |
| `tolerance` | number                    | Allowed absolute difference. Without it, values match to 6 decimals. |
| `data`      | source → file             | Fixture files that replace sources, to pin the definition.           |
| `name`      | string                    | A label in the results.                                              |

A `window` that reaches past the newest data reads up to the data's horizon, the partial last day
included, as a dashboard does, and warns HM4031.

## Checks

| Code   | When                                                                          |
| ------ | ----------------------------------------------------------------------------- |
| HM2018 | A column in a test's `where` or `by` isn't in a source the metric reads.      |
| HM3005 | `sql` uses the reserved `$hm_p`, or is more than one expression.              |
| HM4001 | A percent of total or a 100% stack of a metric that doesn't add up.           |
| HM4003 | A table's rows don't add up to its total for an `additive` SQL metric.        |
| HM4020 | A KPI or bar period touches a target bucket with no value.                    |
| HM4021 | A filter or segment the target can't follow; the block hides it.              |
| HM4022 | A target is split across finer or crossing buckets by days.                   |
| HM4023 | A target `table` is a lookup source, which isn't evaluated yet.               |
| HM4030 | A test fails. The fix rewrites `expect` and is unsafe.                        |
| HM4031 | A test's window reaches past the newest data, so the number can still change. |

`hatchmark explain <code>` explains a check and how to fix it.
