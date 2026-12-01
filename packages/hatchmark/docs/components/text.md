# Text

Notes or a headline sentence between the charts. Its numbers come from the same queries as the rest
of the page, so the prose and the charts never disagree.

```yaml
type: text
title: What moved in October
span: 4
markdown: |
  - Revenue was **{{revenue}}**, {{revenue.change_pct}} against {{revenue.previous}}.
  - The refund rate moved {{refund_rate.change}} to {{refund_rate}}.
  - Definitions are in the [metrics guide](https://example.com/metrics).
```

## Options

| Field                 | Type           | Default  | Description                                                                                                                 |
| --------------------- | -------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `markdown`            | string         | required | The words, in the [Markdown subset](#markdown), with [references](#references).                                             |
| `style`               | `note`, `lede` | `note`   | A note in body text, or one large headline sentence that opens the page.                                                    |
| `span`, `title`, `id` |                |          | As for [every block](../reference/dashboards.md#blocks). At least 4 columns. No `height`: the card is as tall as its words. |

You choose the words; Hatchmark chooses the form. There are no font, colour or size options, so
every text card looks the same.

## Examples

### A headline sentence

```yaml
type: text
style: lede
markdown: Revenue reached {{revenue}}, the best month on record.
```

## Markdown

- Paragraphs, separated by a blank line.
- Lists with `-`, `*` or `+`, or `1.` for numbers.
- `**Bold**` and `[links](https://example.com)`. Links open `http`, `https`, `mailto` or a path on the
  same site.
- A backslash makes the next character literal: `\{\{`, `\<`.

Headings, images, tables and raw HTML are errors (HM3020): the heading is `title`, and numbers by
category belong in a table block.

## References

| Reference               | Shows                                                                      |
| ----------------------- | -------------------------------------------------------------------------- |
| `{{metric}}`            | The metric over the dashboard period, as its KPI shows it (`$1.84M`).      |
| `{{metric.previous}}`   | The metric over the comparison period (`$1.68M`).                          |
| `{{metric.change}}`     | The difference, signed (`+$164K`); percentage points for a percent metric. |
| `{{metric.change_pct}}` | The relative change (`+9.8%`).                                             |

A reference prints the same value as a KPI of that metric, with the page's filters and segments.
Comparisons use the dashboard's `period.compare`. No value prints a dash.

## References in titles

The title of any block takes the same references, so a finding can carry its number:

```yaml
type: bar
title: "The US brings in {{us_revenue_share}} of revenue"
metrics: [revenue]
by: country
```

- A reference in a title reads exactly what it reads in a text block: the metric over the page's
  period, filters and segments, formatted as its KPI shows it. When the reader picks another
  period, value or segment, the title changes with the chart under it.
- No value prints a dash, as in text, so a title never shows a number it does not have. On a
  custom range, a metric that cannot be added up from days prints a dash too.
- Only `{{...}}` is special in a title: Markdown prints as written. Write `\{` for a literal brace,
  in single quotes so YAML keeps the backslash: `title: 'Write \{{revenue}} to show the reference'`.
- In a KPI's title, the comparison fields use that KPI's own `compare` when it sets one, so the
  title and the tile state the same change. Every other title uses the page's `period.compare`.
- The checks are those of text references (HM2003, HM2005, HM2007, HM2011, HM5055). A group's
  title takes no references (HM3007): put the reference in the title of one of its blocks.

## Behavior

- A lede is one or two sentences, at most 140 characters, and the first block of the page.
- A note holds up to 7 paragraphs or list items and 600 characters, about what fits beside a chart.
- Lines stop at 70 characters on wide cards, so they stay readable.
- In a [group](layout.md), a text block keeps at least 4 columns of width.

## Checks

| Code   | When                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------- |
| HM3020 | A heading, image, table or raw HTML.                                                                    |
| HM2003 | A reference names no metric.                                                                            |
| HM2007 | A reference is malformed or names an unknown field.                                                     |
| HM2011 | A comparison reference on a dashboard with `compare: none`.                                             |
| HM2005 | A comparison reference on a metric with no time column.                                                 |
| HM5050 | A lede or a note is too long.                                                                           |
| HM5051 | The text card stretches its row at 1280 px, or in the space a 1440 px window leaves beside the sidebar. |
| HM5052 | `span` is below 4.                                                                                      |
| HM5053 | A lede that isn't the first block, or a second lede.                                                    |
| HM5054 | A number typed into the prose, which won't change with the data. Use a reference.                       |
| HM5055 | A comparison reference to a metric whose KPI compares differently.                                      |
| HM2035 | The row group stacks at a 1440 px window. See [Group checks](layout.md#checks).                         |

`hatchmark explain <code>` explains a check and how to fix it.
