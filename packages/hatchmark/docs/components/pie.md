# Pie and donut

How one total splits into a few parts. A donut states the total in its centre.

```yaml
type: donut
title: The online store takes 58% of revenue
metric: revenue
by: channel
```

## Options

| Field                           | Type           | Default  | Description                                                |
| ------------------------------- | -------------- | -------- | ---------------------------------------------------------- |
| `type`                          | `pie`, `donut` | required | A donut has a hole that states the total.                  |
| `metric`                        | metric name    | required | A metric that adds up across categories: a sum or a count. |
| `by`                            | column         | required | One slice per value.                                       |
| `limit`                         | 1–12           | `5`      | Slices shown; the rest join one "Other" slice.             |
| `span`, `height`, `title`, `id` |                |          | As for [every block](../reference/dashboards.md#blocks).             |

Use a bar chart when the categories are many, similar in size, or not parts of one whole.

## Examples

### A pie with more slices

```yaml
type: pie
metric: orders
by: device
limit: 6
```

## How the numbers work

- Slices are the largest positive categories, largest first. A null value is a category,
  "(empty)".
- Other sums the positive categories past `limit` and says how many it holds: "Other (19 more)".
- Shares divide each slice by the sum of the positive categories, so they add up to 100%.
- The total is recomputed from rows, never summed from the slices.
- Negative and zero categories are left out of the circle and listed under the key. The total still
  includes them.

## Behavior

- Slices start at 12 o'clock and run clockwise. Other is last, in grey.
- The key names each slice with its value and share. On narrow cards it moves under the pie.
- Hover, tap or the arrow keys highlight one slice and show its value and share.
- With nothing to divide, the chart draws an empty ring that says why.

## Checks

| Code   | When                                                                                                 |
| ------ | ---------------------------------------------------------------------------------------------------- |
| HM4001 | Error. The metric doesn't add up across categories: an average, a ratio, a distinct count, a median. |
| HM5010 | Warning. `limit` is above 6.                                                                         |
| HM5011 | Warning. Other is larger than every slice shown.                                                     |
| HM4061 | Warning. Some categories are negative, so they are left out of the circle.                           |

`hatchmark explain <code>` explains a check and how to fix it.
