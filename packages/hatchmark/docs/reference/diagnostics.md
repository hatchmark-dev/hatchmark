# Diagnostics

Every Hatchmark command that checks files reports problems in one format. People read the human
form in a terminal. Agents and tools read the JSON form, a versioned contract described here.
`hatchmark explain <code>` explains one code and how to fix it.

## Human form

```
error[HM2003]: unknown metric "net_revenu"
 --> dashboards/sales.yaml:14:13
   |
14 |     metric: net_revenu
   |             ^^^^^^^^^^ no file metrics/net_revenu.yaml
   = help: did you mean "net_revenue"?
   = valid: gross_revenue, net_revenue, orders, refunds
   = fix (unsafe): replace with "net_revenue"   ·   hatchmark explain HM2003

failed: 1 error, 0 warnings
```

The layout may change between releases. Don't parse it; use the JSON form.

## JSON form, format_version "1"

A report is one line of JSON on stdout:

```json
{"format_version":"1","ok":false,"error_count":1,"warning_count":0,"diagnostics":[...]}
```

| Field                          | Type    | Description                                                                              |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------- |
| `format_version`               | `"1"`   | Changes only when a field is removed or changes meaning. Ignore unknown fields.          |
| `ok`                           | boolean | `false` when there is at least one error. Warnings alone keep it `true`.                 |
| `error_count`, `warning_count` | integer | Counts by severity. Notes aren't counted.                                                |
| `diagnostics`                  | array   | Sorted by file, line, column, severity and code, so the same input gives the same bytes. |

### Each diagnostic

| Field      | Required | Description                                                                                                    |
| ---------- | -------- | -------------------------------------------------------------------------------------------------------------- |
| `code`     | yes      | A stable code such as `HM2003`, never reused for another problem.                                              |
| `severity` | yes      | `"error"`, `"warning"` or `"note"`.                                                                            |
| `message`  | yes      | One line, lowercase, no trailing period.                                                                       |
| `docs`     | yes      | The command that explains the code: `hatchmark explain HM2003`.                                                |
| `file`     | no       | Project-relative path with forward slashes.                                                                    |
| `pointer`  | no       | An RFC 6901 JSON Pointer into the file's parsed value.                                                         |
| `range`    | no       | Where the problem is. See [Ranges](#ranges).                                                                   |
| `frame`    | no       | `{ text, column, more }`: the source line at `range.start.line`, as a window from `column` on long lines.      |
| `label`    | no       | Short text under the caret.                                                                                    |
| `expected` | no       | The valid values, when there is a closed set.                                                                  |
| `help`     | no       | Advice. When there are several options, line breaks (`\n` in JSON) separate them.                              |
| `fix`      | no       | A proposed repair. See [Fixes](#fixes).                                                                        |
| `suggest`  | no       | On codes for a feature Hatchmark doesn't offer: the start of the `hatchmark suggest` command that asks for it. |

### Ranges

`{"start": {"line", "column"}, "end": {"line", "column"}}`, 1-based, end exclusive.

- Columns count Unicode code points, so an emoji is one column. Lines break at `\n`, `\r\n` and `\r`.
- A range is always inside the checked text and never empty, except the zero-width span at the end
  of an empty file.
- Ranges refer to the exact text that was checked and are never updated. Apply fixes from the end of
  the file backwards, or run `check` again after each edit.

### Code ranges

| Codes  | Area                                 |
| ------ | ------------------------------------ |
| HM1xxx | Files and YAML syntax                |
| HM2xxx | References between files and to data |
| HM3xxx | Spec shape                           |
| HM4xxx | Data rules                           |
| HM5xxx | Design rules                         |
| HM6xxx | API and serving                      |
| HM9xxx | Internal errors                      |

## Fixes

A fix is `{ range, text, applicability, description }`: replace `range` with `text`, verbatim. An
empty range inserts at that point.

- `"safe"`: can't change what the file means beyond the repair, such as fixing letter case or quoting
  a value YAML reads as a number. `hatchmark check --fix` applies only these.
- `"unsafe"`: likely, but read it first. Replacing a misspelled metric with the closest one could
  pick the wrong metric.

## Default notes

Some choices differ between companies, such as where a week starts. Each has a documented default
and an option. When a project relies on one, `check` reports an HM4040 note naming the default and
the option. Setting the option, even to its default, silences the note.

The human form folds them into one line per file; `hatchmark check --json` lists every note.

```
note[HM4040]: dashboards/sales.yaml: 3 default definitions, listed in hatchmark check --json
```

Notes don't change `ok`, the counts or the exit code, even with `--strict`, and `check` leaves them
out while the project has errors.

| Default                                               | Reported on                                                                                                          | Option                                                                                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A time series starts at the start of its first bucket | each `line`, `area` or time `bar` that can show a grain above day, unless every period the page offers is `all_time` | block `edges: clip`                                                                                        |
| Buckets the data doesn't fully cover are marked       | each `line`, `area` or time `bar`                                                                                    | block `incomplete: hide` or `show`                                                                         |
| Charts end at the newest source's horizon             | each dashboard without `period`                                                                                      | `period: {asOf: latest_common_data, range: last_12_months, compare: previous_period}`, or a date as `asOf` |
| Weeks start on Monday                                 | `hatchmark.yaml`, when a week block or a week range such as `{last: 4, unit: week}` relies on it                     | `anchors.week`, or a block's grain anchor                                                                  |
| Quarters start on Jan 1, Apr 1, Jul 1 and Oct 1       | `hatchmark.yaml`, when a quarter block or range relies on it and neither `anchors.quarter` nor `anchors.year` is set | `anchors.quarter`, or a block's grain anchor                                                               |
| Years start on Jan 1                                  | `hatchmark.yaml`, when a year block or a range such as `year_to_date` relies on it                                   | `anchors.year` (a quarter start when `anchors.quarter` is set), or a block's grain anchor                  |
| An interval ending at a bucket end counts in it       | metrics with `active`                                                                                                | `active.ends`                                                                                              |
| A split entity takes its current group                | `per_entity` metrics                                                                                                 | `group_at`                                                                                                 |
| A source is complete through its newest timestamp     | each source a dashboard reads by a metric's time column, on its entry in `hatchmark.yaml`                            | source `freshness`                                                                                         |
| A flow target splits by days at a finer grain         | each target a block shows, on a metric that adds up over time                                                        | target `prorate`                                                                                           |
| A point-in-time target moves linearly                 | each point-in-time target a block shows                                                                              | target `path`                                                                                              |

## Suggesting a feature

Diagnostics for a feature Hatchmark doesn't offer carry `suggest`, and `hatchmark check` ends with
one line: `Missing something? Suggest it: hatchmark suggest ...`. Add `--title` and `--body` to send
it; in a person's terminal it asks for them and sends only after a confirmation. The codes are
HM2016, HM2019, HM2033, HM4002, HM4023, HM4041 and HM5040. See [suggest.md](suggest.md).

## YAML syntax

Spec files are YAML 1.2 with the core schema, one document per file, with the `.yaml` extension.

- `yes`, `no`, `on`, `off` and dates such as `2026-01-01` are strings. Unquoted `2026`, `1.5`,
  `true` and `null` are a number, a boolean and null; where a string is expected, HM3003's safe fix
  quotes the value as written (`"0012"`, not `"12"`).
- Duplicate keys are HM1003. Anchors, aliases, merge keys, custom tags, non-string keys, a `%YAML`
  directive other than 1.2 and a second document are HM1006.
- Numbers are written as JSON writes them: `0123`, `+1`, `0x10`, `.5` and `.inf` are HM1006, and the
  safe fix quotes them.
- SQL must be a literal block (`sql: |`): a folded value joins lines, so a `--` comment would hide
  the rest.
- A `#` after a space starts a comment, so `value: Store #12` reads as `Store`. A filter value, a
  select default or a one-line `sql` followed by a comment is HM1008; quote the value.
- A `.json` or `.yml` file where a spec belongs isn't read (HM1007).
- Only the first syntax error in a file is reported (HM1002).

Layout checks such as chart width, card height and KPI rows are on the pages they apply to:
[dashboards](dashboards.md#heights), [KPI](../components/kpi.md#checks) and
[Group](../components/layout.md#checks). Query column checks (HM2052) are in
[metric queries](project.md#metric-queries).
