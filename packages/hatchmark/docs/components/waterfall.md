# Waterfall

A waterfall shows how a balance got from where it started to where it ended: ARR at the start of the
year, the new, expansion, contraction and churned ARR that moved it, and ARR at the end. Each change
is a bar that floats on the running total.

```yaml
type: waterfall
title: ARR grew $1.97M this year, led by new business
metric: arr
steps: [new_arr, expansion_arr, contraction_arr, churned_arr]
```

| Field    | Meaning                                                                                                                                            |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`   | `"waterfall"`.                                                                                                                                     |
| `metric` | The balance: a point-in-time sum or count, such as ARR read from a daily snapshot table with `over_time: last`.                                    |
| `steps`  | 1 to 10 flow metrics over the period, in the order they are drawn. Each is drawn with its own sign, so a loss is a metric whose value is negative. |
| `height` | Optional card height: `compact`, `default` or `tall`.                                                                                              |

Blocks also take the usual `id`, `title` and `span`. Churn stored as a positive amount becomes a
negative step with a SQL metric, such as `sql: -sum(amount)` with `additive: true`.

## What the numbers are

- **Start is the metric when the period starts**: its value over the window that ends where the
  period begins and is as long as the period's range. For a snapshot metric that is the last
  snapshot before the period. A to-date range starts where its month, quarter or year starts, not
  where the comparison period would.
- **End is the metric when the period ends**, read the way a KPI reads it, through the last complete
  day or the data's horizon.
- **Steps are summed over the period** with the same window and the same filters, segments and
  horizon as the ends, so all of them cover the same rows.
- **Start and end come from the data, never from the steps.** When start plus the steps does not
  equal the end, the difference is drawn as its own "Unexplained" bar before the end, and the build
  warns with HM4092. Hatchmark never moves a number to close the gap.
- **The gap is exact for integer and DECIMAL columns**, as money columns usually are: any
  difference, however small, is Unexplained. The exceptions are a value with a fractional part and
  more than 15 significant digits, and an integer beyond 2^53 (about 9e15), which are checked like
  floats.
- **Float columns allow for rounding.** When the metric or a step sums a FLOAT or DOUBLE column,
  Hatchmark keeps float results to 15 significant digits, so a difference within 1e-9 of the larger
  balance, or within 1e-14 of the bars' total size, is treated as rounding and not drawn.
- With `range: all_time` the bridge starts at 0, before the first row.
- Filters, segments and the period filter recompute every bar.

## What it draws

- The start and end bars rise from zero in a neutral grey; each step floats from the running total
  before it to the total after it, with a thin line joining the bars. A start of 0, as over all
  time, draws no bar: the first step rises from the baseline.
- A step's colour judges its direction by the metric's `better`: the good colour when it moves the
  metric the right way, the bad colour otherwise. With `better: neutral` steps use the first series
  colour, which makes no judgement. A step with no change is a thin tick on the running total.
  Unexplained is in the muted context colour.
- Each bar carries its value, signed for the steps (+$1.94M, −$706K), when every value fits above
  its bar. On narrow cards and phones the chart turns into rows, names on the left and values on
  the right, so long step names never get cut.
- Hover, tap or the arrow keys show a tooltip with the bar's name, the change and the balance after
  it. Screen readers get the same numbers in a hidden table.
- With no value at the end the card says why: "No ARR in this period" or "No complete day yet".
  When the data begins inside the period there is no start to bridge from, so the card draws the
  end bar alone with "No ARR at the start of this period".

## Checks

| Code     | When                                                                                                                                                                          | Fix                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `HM4090` | Error. The metric is not point-in-time or reads the first or average snapshot, a step is not a flow, or either does not add up (an average, median, distinct count or ratio). | Bridge a point-in-time sum or count with flow steps built from its rows. |
| `HM4091` | Error. The metric and its steps are in different units.                                                                                                                       | Use steps in the metric's own unit.                                      |
| `HM4092` | Build warning. Start plus the steps does not equal the end; the gap is drawn as Unexplained.                                                                                  | Add the missing step, or align the filters and sources.                  |
| `HM2024` | Warning. `span` under 3; the chart is drawn 3 columns wide.                                                                                                                   | Set `span` to 3 or more.                                                 |
