# Funnel

A funnel counts how many reach each step of a path, such as sessions that view a product, add to
cart, start checkout and order, and shows the share of each step that reaches the next.

```yaml
type: funnel
title: Three in four product viewers never add to cart
steps: [sessions, product_viewers, carts, checkouts, orders]
```

| Field   | Meaning                                                                                   |
| ------- | ----------------------------------------------------------------------------------------- |
| `type`  | `"funnel"`.                                                                               |
| `steps` | 2 to 8 metrics, in the order people pass through them. Each counts what reaches its step. |

Blocks also take the usual `id`, `title` and `span`. The card grows with its rows, so it takes no
`height`.

Each step is its own metric, so a step can come from any table: a column per step, or one table of
events with a `filters` entry per step, such as `count_distinct` of `session_id` where
`event = 'add_to_cart'`. Label each metric with a plural noun ("Product viewers", "Carts"): the
rows read "23.6% of product viewers".

## What the numbers are

- **Every step is read over the same window**, with the same filters, segments and period filter,
  and through the same last complete day, so a step whose source arrives later does not lower the
  share of the step after it.
- **The share under a step is its value divided by the step before it.** The last row also shows
  the overall share: the last step divided by the first.
- Shares are never clamped. A step larger than the one before it, such as orders placed with Buy
  now that skip the cart, shows a share above 100%.
- A step without a value shows a dash, and the shares on either side of it are blank.
- Distinct counts are read per step, never added up. On a custom range they need a preset, as in
  every other block.

## What it draws

- One row per step: the step's label and its count on top, and a bar on a full-width track below,
  scaled to the largest step, so the empty part of the track is what was lost.
- Under each step after the first, its share of the step before. With three steps or more, the step
  after the largest drop also says how many drop off there, in the bad colour.
- The rows keep their layout on phones, and long labels wrap instead of being cut.
- With no data in the period the card says "No sessions in this period" or "No complete day yet".

## Checks

| Code     | When                                                                                       | Fix                                                  |
| -------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `HM4093` | Error. A step is not a count: an average, a median, a ratio, a percentage or a min or max. | Count each step with a sum, count or distinct count. |
| `HM4094` | Error. The steps are in different units, such as dollars and sessions.                     | Count every step in one unit.                        |
| `HM3007` | Error. A metric is listed twice in `steps`.                                                | List each metric once.                               |
| `HM2024` | Warning. `span` under 3; the funnel is drawn 3 columns wide.                               | Set `span` to 3 or more.                             |
