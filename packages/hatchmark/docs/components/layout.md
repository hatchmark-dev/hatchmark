# Group

A group lays out blocks together in one cell of the grid: in a row or in a column, inside one card
or as separate cards. Use it for a rail of KPIs beside a map, or for a headline card that holds a
large figure and a row of smaller ones.

```yaml
- type: map
  geo: world-countries
  region: issuer_country
  value: payment_volume
  span: 9
- type: group
  span: 3
  direction: column
  blocks:
    - { type: kpi, metric: payment_volume, sparkline: true }
    - { type: kpi, metric: auth_rate, sparkline: true }
    - { type: kpi, metric: chargeback_rate, target: network_limit }
    - { type: kpi, metric: payments }
```

| Field       | Meaning                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `blocks`    | The blocks in the group, at least 2. Any block type but `table` in a column; a group inside a group holds no further groups.                |
| `direction` | `row` (default): the blocks sit side by side. `column`: they stack.                                                                         |
| `span`      | Width in the 12-column grid, 1–12. Default 12.                                                                                              |
| `card`      | `true` (default): one card holds the blocks, divided by hairlines. `false`: each block keeps its own card and the group only arranges them. |
| `title`     | Optional card title, for a group drawn as a card.                                                                                           |

What it draws:

- **KPIs.** Consecutive KPIs in a group form one strip that follows the group's direction: side by
  side in a row, stacked in a column.
- **Widths in a row.** The blocks share the group's width in proportion to their `span`, so in a
  group of span 8, a chart of span 6 beside one of span 2 takes three quarters. A KPI counts as
  span 3 unless it sets one, and a strip counts as the sum of its KPIs, so five KPIs stay on one
  row. Nothing in a row is drawn below its minimum width: a chart keeps the inside of a 3-column
  card, a text block keeps 4 columns, and a KPI keeps a tile wide enough for its value. A strip
  divides its width by its KPIs' spans, so each KPI is measured at its weighted width, and a strip whose narrowest KPI would fall
  below its tile draws its KPIs one above the other at that width. When a share falls below that at a page
  width, the row is drawn as a column at that width, one block above the other, and side by side
  again where it fits. A group's own minimum is that of its widest block, so a group too narrow
  even for that is widened.
- **Height.** A group is as tall as the tallest card in its grid row, so a 3-column rail is as tall
  as a 9-column map beside it, and its blocks share the extra height. When the group's own content
  is the tallest, it sets the row's height instead. Charts in a row group take part in the row's
  height presets like charts beside it ([Heights](../dashboards.md#heights)); charts stacked in a
  column keep their own preset.
- **Phones and narrow screens.** Below 1024 px a row group stacks its blocks, the KPIs of a strip
  sit two per row, and a KPI alone in its strip fills the width.

## A headline card

A group inside a group lays out one level further, which is enough for a headline card: one large
KPI with its target, and a row of four KPIs under it.

```yaml
- type: group
  span: 7
  direction: column
  blocks:
    - { type: kpi, metric: arr, height: tall, target: year_end }
    - type: group
      direction: row
      blocks:
        - { type: kpi, metric: net_new_arr }
        - { type: kpi, metric: new_arr }
        - { type: kpi, metric: churned_arr }
        - { type: kpi, metric: accounts }
- type: bar
  metrics: [new_arr, expansion_arr]
  grain: month
  stack: true
  span: 5
```

A group inside a group takes `direction`, `span` (its share of an outer row) and `blocks`. It draws
no card of its own: inside a card it is divided by hairlines, and inside a group with `card: false`
its blocks keep their own cards.

## Checks

- A group holds at least 2 blocks (HM3005).
- A group inside a group cannot hold another group (HM3007).
- A column group cannot hold a table: a column is too narrow for one (HM3007). Put the table in its
  own row, or use a row group.
- A group with `card: false` takes no `title` (HM3007).
- A row group drawn as a column at 1440 px because a share is below its block's minimum is a
  warning (HM2035). Narrower pages may stack a row that fits at 1440 px.
- A group of only KPIs that fills less than a third of the row a taller chart beside it sets is a
  warning (HM5080). Its help prints the changes that would fill the row for that group, such as
  `direction: column` or `span: 12`.

Block ids still default to `<type>_<index>`, counting the blocks inside groups in the order they
are written, so a dashboard without groups keeps its ids. Diagnostics point into the group, such as
`/blocks/1/blocks/2/target`.
