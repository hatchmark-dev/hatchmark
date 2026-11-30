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

Each step is an aggregate or SQL metric with a time column that counts something: a sum, a count or
a distinct count. A step can come from any table: a column per step, or one table of events with a
`filters` entry per step, such as `count_distinct` of `session_id` where `event = 'add_to_cart'`.
Label each metric with a plural noun ("Product viewers", "Carts"): the rows read "23.6% of Product
viewers".

## What the numbers are

- **Each share divides two totals.** Every step is counted on its own over the period, and the
  share under a step is its total divided by the total of the step before. Hatchmark does not
  follow people from one step to the next: it does not check that someone who ordered also viewed
  a product, or in which order they did. When steps must count the same people in order, build
  that into the step metrics or the data.
- **Every step is read over the same window**, with the same filters, segments and period filter,
  and through the same last complete day, so a step whose source arrives later does not lower the
  share of the step after it.
- The overall share is the last step divided by the first, shown under the list with three steps
  or more.
- Shares are never clamped. A step larger than the one before it, such as orders placed with Buy
  now that skip the cart, shows a share above 100%. Bars are scaled to the largest step, so a step
  larger than the first still fits.
- A step without a value shows a dash, and the shares next to it are left out.
- Distinct counts are read per step, never added up. On a custom range, or for several values of a
  multiple select that cannot be added up, those steps show a dash and the card asks for a preset;
  the other steps keep their values.

## What it draws

- One row per step: the step's label and its count on top, and a bar on a full-width track below,
  so the empty part of the track is what was lost.
- Under each step after the first, its share of the step before. With three steps or more, the step
  after the largest drop also says how many drop off there, as a whole percent, in the bad colour.
- Shares under 10% have two decimals, others one.
- The rows keep their layout on phones, and long labels and titles wrap instead of being cut.
- Step labels appear in the notes and messages exactly as written, so "Sessions" reads "53.7% of
  Sessions".
- With no data in the period the card says "No Sessions in this period" or "No complete day yet".
  When one step's source ends before the period starts, it names that step: "No Orders data for
  this period yet". A period that ends inside the last day says it is in progress.
- With some steps withheld, "Pick a preset to see …" or "Can't add up … across …" names them as
  written.

## Checks

| Code     | When                                                                                                                                     | Fix                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `HM4093` | Error. A step is not a count: an average, a median, a ratio, a percentage, a formula, or a snapshot read with over_time avg, min or max. | Make each step an aggregate or SQL sum, count or distinct count. |
| `HM4094` | Error. The steps are in different units, by their format and currency, such as dollars and sessions.                                     | Count every step in one unit.                                    |
| `HM4095` | Error. A step has no time column while the others do, so it would count every row.                                                       | Give the step's metric a time column.                            |
| `HM3007` | Error. A metric is listed twice in `steps`.                                                                                              | List each metric once.                                           |
| `HM2024` | Warning. `span` under 3; the funnel is drawn 3 columns wide.                                                                             | Set `span` to 3 or more.                                         |

A SQL metric is checked by its expression: one that starts with `avg`, `median` or a quantile is
rejected, and any other is taken as a count, so make sure a SQL step counts something.
