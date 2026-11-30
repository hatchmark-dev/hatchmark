# Map

A filled (choropleth) map, or a proportional symbol map: one metric per US state, US county,
country, or state, province or region of one of nine countries, with a ranked bar list of the same
values beside it.

```yaml
type: map
title: Revenue per customer by state
geo: us-states
region: state
value: revenue_per_customer
```

| Field     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `geo`     | `us-states` (50 states, DC and Puerto Rico), `us-counties` (every county of the 50 states, DC and Puerto Rico), `world-countries`, or a country's first-level divisions: `canada-provinces`, `uk-nations`, `uk-regions`, `germany-states`, `france-regions`, `australia-states`, `india-states`, `brazil-states`, `mexico-states`, `japan-prefectures`. [geo.md](../geo.md) lists the sources, projections and which regions are drawn. |
| `region`  | The column naming each row's region: a code (USPS, FIPS, ISO 3166 alpha-2, alpha-3 or numeric, ISO 3166-2) or an English name, matched ignoring case, accents, punctuation and spacing. Counties match by 5-digit FIPS code or by name with their state, such as `Los Angeles County, CA`.                                                                                                                                              |
| `value`   | The metric that colours each region. A rate, ratio or average reads well; a sum or a count mostly shows where people are (HM5040), so show it with `shape: symbols`.                                                                                                                                                                                                                                                                    |
| `values`  | Instead of `value`: 2 to 4 metrics the card switches between, the first shown first. See "Switching metrics" below.                                                                                                                                                                                                                                                                                                                     |
| `focus`   | Optional, world-countries only. A preset such as `europe` or `eu27`, or a list of countries, framed to fit them with the land around them drawn faint. See "Region maps" below.                                                                                                                                                                                                                                                         |
| `shape`   | Optional. `regions` (default) draws the boundaries. `tiles` draws one equal tile per state, DC and Puerto Rico; us-states only. See "Tile grid" below. `symbols` draws the boundaries with a circle on each region sized by the value. See "Symbols" below.                                                                                                                                                                             |
| `tile`    | Optional, with `shape: tiles`. `square` (default) or `hex`.                                                                                                                                                                                                                                                                                                                                                                             |
| `scale`   | Optional. How values become colour classes; see below. Not used with `shape: symbols` (HM2036).                                                                                                                                                                                                                                                                                                                                         |
| `pair`    | Optional. `bars` (default) adds a ranked bar list of the same values, beside the map on wide cards and under it on narrow ones. `none` draws the map alone.                                                                                                                                                                                                                                                                             |
| `missing` | Optional. `hatch` (default): regions without a value are drawn crosshatched on the land colour.                                                                                                                                                                                                                                                                                                                                         |

Every region is computed once, from all rows whose value names it, as a table computes a row: a
ratio such as revenue per customer divides the region's revenue by its distinct customers, so rows
spelled `CA`, `California` and `06` count each customer once. Rows that name no region, name an
ambiguous one or name a region the map does not draw are left out of the map, the bar list and the
total, and each case gets its own warning. The dashboard period and select filters apply as for any
block, except that a select filter on the map's own region column keeps every spelling of the
picked region: with `California` selected, rows spelled `CA` and `06` stay in, on the map and in
every other block on that column. When maps of several geographies read the column, the picked value
keeps every spelling of the region it names in each geography. A picked value that names no region
keeps only that exact value.

## Switching metrics

`values` puts a switch in the card head, one button per metric, so one map answers several
questions about the same regions without a card for each.

```yaml
type: map
title: Where card payments come from
geo: world-countries
region: issuer_country
values: [payment_volume, auth_rate, chargeback_rate]
```

Each metric is drawn exactly as its own one-metric map would be: its own window (each ends at its
own sources' latest data), colour classes, legend labels, ranked bar list, note on rows that are
not on the map, tooltip and screen-reader table, all computed at build time, so switching needs no
query. The legend keeps one position and width across the metrics, so switching changes only its
colours and labels. A volume
in dollars and a rate in percent never share a scale. `scale.type` and `scale.classes` apply to
every metric; `breaks` and `midpoint` are in one metric's unit, so with `values` they are an error
(HM3007). Map a metric on its own with `value` when it needs them.

The heading follows the chosen metric: without a `title` it reads "Payment volume by country",
"Authorization rate by country" and so on, and with one the subtitle names the metric. The switch
is local to the card, like a card's own `grains`, and keeps its choice when the period or a filter
changes. HM5040 checks each metric in `values` on its own. Each metric also gets its own match
report in `hatchmark build --json`, marked with `metric`, and its own HM5041 to HM5043 warnings,
naming the metric (`map "volume" (auth_rate) leaves out 2 rows`). Each report and the note under
each panel count exactly the rows that metric's one-metric map would.

## Region maps

`focus` turns a world map into a map of one region: a continent, a trading bloc or any list of
countries. The map is framed to fit them, and the countries around them stay as faint context land,
lighter than the land under the region and without borders between them, so the region keeps its
place on the globe and reads as one shape. Context land has no data, no hover and no hatch, so a
country in the focus without data (crosshatched) never looks like one outside it. Small slivers of
context land at the frame's edge are left out.

```yaml
type: map
title: Conversion rate across Europe
geo: world-countries
region: country
value: conversion_rate
focus: europe
```

A list works for any grouping a preset does not cover. Countries are written as the region column
can write them: an ISO 3166 code (alpha-3, alpha-2 or numeric) or an English name, each once. The
22 members of the Arab League, for example:

```yaml
focus:
  [
    DZA,
    BHR,
    COM,
    DJI,
    EGY,
    IRQ,
    JOR,
    KWT,
    LBN,
    LBY,
    MRT,
    MAR,
    OMN,
    PSE,
    QAT,
    SAU,
    SOM,
    SDN,
    SYR,
    TUN,
    ARE,
    YEM,
  ]
```

Only rows for countries in the focus are on the map, in the bar list, the total, the shares and the
colour classes. Rows for other countries are counted in their own note under the map ("Outside
Europe: 2,356 rows with United States, Canada, Japan."), apart from the "Not on the map" note, and
in the match report with the status `outside`; they get no warning, since leaving them out is what `focus`
asks for. A country in the focus too small to draw at the map's scale, such as Singapore in
South-eastern Asia or Malta in the EU, is drawn as a dot at its location, like on the world map.
A dot far from the rest of the focus would stretch the frame across empty ocean, so it is left out
of the drawing: one more than about 1,000 km, and more than 15% of the box's longer side, outside
the box around the focus's other countries, or outside a preset's own frame. Bouvet Island in
`latin-america-and-the-caribbean`, Svalbard in `europe`, and Heard Island and the islands of
Micronesia and Polynesia in `oceania` are such dots; the map is centred on Greenwich, so it can't
frame the whole Pacific in one piece. The country keeps its value, rank, share, bar list row and
place in the total, and a note under the map names every such country ("Not drawn, outside the
frame: Bouvet Island.").

The frame fits each country's main body and each dot it draws, so overseas parts such as French Guiana, Alaska or
Svalbard do not stretch it. Presets that hold a very large country have a frame of their own:
`europe` and `eastern-europe` colour all of Russia, which is in Europe in UN M49, but frame the
continent, so Russia is cut at the frame's eastern edge. A preset's frame always holds the main
body of every other country in it. A focus country whose usual label point falls outside the frame,
such as Russia on `europe`, is anchored on its visible land, so its symbol and tooltip stay on the
map. The frame keeps an aspect between 3:4 and
12:5, adding context land on the short side.

| Preset                                                                                                                                                                                                                                                                                                                                                                                                                             | Countries                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `africa`, `americas`, `asia`, `europe`, `oceania`                                                                                                                                                                                                                                                                                                                                                                                  | UN M49 regions, from the [UN Statistics Division](https://unstats.un.org/unsd/methodology/m49/overview/).                                                                                 |
| `northern-africa`, `sub-saharan-africa`, `eastern-africa`, `middle-africa`, `southern-africa`, `western-africa`, `latin-america-and-the-caribbean`, `caribbean`, `central-america`, `south-america`, `northern-america`, `central-asia`, `eastern-asia`, `south-eastern-asia`, `southern-asia`, `western-asia`, `eastern-europe`, `northern-europe`, `southern-europe`, `western-europe`, `australia-and-new-zealand`, `melanesia` | UN M49 sub-regions and intermediate regions, from the same table. Micronesia and Polynesia are left out: each of their countries is only a dot at the map's scale.                        |
| `eu27`                                                                                                                                                                                                                                                                                                                                                                                                                             | The 27 member states of the European Union ([european-union.europa.eu](https://european-union.europa.eu/principles-countries-history/eu-countries_en)).                                   |
| `mena`                                                                                                                                                                                                                                                                                                                                                                                                                             | Middle East and North Africa as the IMF groups it in its Regional Economic Outlook: Middle East and Central Asia (October 2025): 22 countries and territories, without Israel or Türkiye. |

UN M49 does not list Taiwan, Kosovo, Northern Cyprus or Somaliland, which the world map draws; the
presets place each with its neighbour (Eastern Asia, Southern Europe, Western Asia and Eastern
Africa). Northern Cyprus and Somaliland are drawn inside the borders of Cyprus and Somalia, so any
focus with Cyprus or Somalia, whether a preset such as `eu27` or `mena` or a list, takes them too.
Preset names are matched ignoring case, spaces and punctuation, and `&` reads as `and`, so
`South-eastern Asia` and `Latin America & the Caribbean` work too.

## Tile grid

`shape: tiles` replaces the boundaries with a grid of equal tiles, each labelled with its state code
and laid out roughly where the state lies. On a boundary map, Texas and Montana dominate and Rhode
Island, Delaware and DC are a few pixels, so a rate looks most like the large, empty states. With
tiles every state carries the same weight, which suits rates, rankings and comparisons between
states. Tiles do not show geography: use the boundaries when where things are matters, such as
regional patterns across a border.

```yaml
type: map
geo: us-states
shape: tiles
region: state
value: revenue_per_customer
```

`tile: square`, the default, is the recommended tile. Squares in rows and columns give the code the
most room, so labels stay legible down to a narrow card, and the grid is easy to scan along a row.
`tile: hex` keeps more neighbours touching (each tile has six sides), at the cost of tighter labels
and a staggered grid. The page carries no boundary data for a tile map, so it is lighter than a boundary map.

## Symbols

`shape: symbols` shows totals: revenue, orders or payment volume per region. A filled map
of a total colours the largest regions darkest whatever the business does (HM5040); a circle whose
area is the value says how much each region contributes, and a small state with a large total gets
a large circle.

```yaml
type: map
title: Revenue by state
geo: us-states
shape: symbols
region: state
value: revenue
```

- Each region with a positive value gets one circle at its label point (see [geo.md](../geo.md)),
  with its area proportional to the value: twice the revenue, twice the area. The largest value gets
  a 26 px radius on a desktop map and 16 px on a map narrower than 400 px, and the circles shrink with
  the map on narrower cards. A value whose circle would be under 2 px is drawn as a small solid dot,
  so it stays on the map: the cutoff is that value rounded up to two significant digits (and to at
  least the format's smallest step, such as $0.01), and the key names it exactly.
- Circles are drawn largest first, each over a card-coloured halo, so a small circle on top cuts the
  ring below it and takes the pointer. They are hollow with a faint fill, so overlapping circles
  stay readable. The small-state leader labels of a filled map are left out: the circle marks the
  state.
- The largest regions are labelled with their name and value (five on a desktop map, three on a
  narrow one), each placed beside its circle where it overlaps no other label, no circle or dot and
  no inset frame, or left out.
- The key above the map shows one set of round values as nested circles (at most the largest value,
  about a quarter and a sixteenth of it), the dot with its cutoff ("Under $2.49M": every value under it is a dot, and only those), the
  number of regions with no circle because their value is zero or negative, and the "No data"
  swatch. The key's circles scale with the map, so they always match the map's, and its labels stay at 12 px. Regions with rows are
  drawn in the land colour; regions without rows are crosshatched as on a filled map, and a period
  with no rows at all draws plain land.
- The bar list, tooltip, keyboard steps, match report, note and HM5041 to HM5043 warnings are the
  same as on a filled map, and every region value is computed the same way.
- A negative value has no area, so its region gets no circle and the build warns (HM5045); a zero
  gets no circle and no warning. `hatchmark build` checks every view the page carries (each period
  preset and each select or segment choice) and names each region negative in any of them;
  `hatchmark check` checks the default view. Size by a metric that is zero or more.
- A rate, ratio, average, distinct count or median does not add up across regions, so a circle's
  area would read as an amount it is not (HM5044): colour the regions by it instead.

With `values`, each metric is sized on its own: the largest value of each gets the largest circle,
and the key follows the chosen metric. The circles are not comparable across metrics, which differ
in unit anyway. When the period or a filter changes, the largest value of the new view sets the
scale, so compare sizes within one view, and values with the tooltip or the bar list.

## US counties

`geo: us-counties` draws all 3,222 counties and county equivalents of the 50 states, DC and Puerto
Rico (parishes, boroughs, census areas, independent cities, Connecticut's planning regions and
Puerto Rico's municipios) in the same frame as the state map, with Alaska, Hawaii and Puerto Rico
in insets and the state lines drawn over the counties.

```yaml
type: map
title: Unemployment rate by county
geo: us-counties
region: county_fips
value: unemployment_rate
```

The region column holds a 5-digit FIPS code (`06037`; an integer column that dropped the leading
zero, `6037`, matches too) or a name with its state: `Los Angeles County, CA`, `Los Angeles, CA`
and `Los Angeles County, California` are the same county, and `St.` also matches `Saint`. A
county name alone never matches, because most names repeat across states (there are 30 Washington
Counties), and a name that is both a county and an independent city of one state, such as
`Fairfax, VA`, is ambiguous; use the code or the full name (`Fairfax County, VA`, `Fairfax city, VA`).
Counties retired since 2010 that data from older years still carries, such as Connecticut's eight
counties, are reported as not drawn, so the warning names them instead of calling them typos.

On a map of more than 500 regions the borders are thinner and the bar list shows the ten highest
counties with a value, followed by how many have one. When the metric is not additive, such as a
rate or an average, the list ranks only counties of 20,000 or more people (Census Bureau estimates
for July 1, 2024), so a handful of tiny counties can't fill it, and says so when none of them has a
value. The list numbers its rows among the counties it ranks; the tooltip gives each county's rank
among all of them, and the map and table still cover every county. Symbols are not available on a
county map (HM2037): 3,222 circles cover each other. The tooltip and the screen-reader table cover every
county: those with a value in rank order, then those without one as "No data", and the arrow keys
step through them in the same order. A county map adds about 210 KB (gzipped) to its page,
and only pages that draw one carry the county boundaries.

## Countries

Nine countries have their first-level divisions built in, each as its own `geo`:

| `geo`               | Regions                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| `canada-provinces`  | 10 provinces and 3 territories                                                 |
| `uk-nations`        | England, Scotland, Wales and Northern Ireland                                  |
| `uk-regions`        | The 12 ITL1 regions: England's 9 regions, Scotland, Wales and Northern Ireland |
| `germany-states`    | 16 states (Länder)                                                             |
| `france-regions`    | 13 metropolitan regions and 5 overseas regions, which are drawn in insets      |
| `australia-states`  | 6 states and 2 territories                                                     |
| `india-states`      | 28 states and 8 union territories                                              |
| `brazil-states`     | 26 states and the Federal District                                             |
| `mexico-states`     | 31 states and Mexico City                                                      |
| `japan-prefectures` | 47 prefectures, with Okinawa in an inset                                       |

```yaml
type: map
title: Revenue by province
geo: canada-provinces
region: province
value: revenue
```

The region column can hold the ISO 3166-2 code (`CA-QC`, or `QC` alone), the statistics office's
code, or a name in English or the local language, such as `Quebec` or `Québec`, `Bavaria` or
`Bayern`, `Aichi`, `Aichi-ken` or `愛知県`. Regions that have been merged away and that older data
still uses, such as France's regions before 2016, are reported as not drawn. [geo.md](../geo.md)
lists every form each geography matches and how India's disputed borders are drawn.

## Scale

| Field      | Meaning                                                                                                                                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`     | `quantile` (default): each class holds about as many regions. `threshold`: classes split at `breaks`. `linear`: equal-width classes from the lowest to the highest value.                                                                |
| `classes`  | 3 to 7, default 5. With `breaks` it is the number of breaks plus one and can be left out.                                                                                                                                                |
| `breaks`   | For `threshold`: ascending class boundaries in the metric's unit. A value equal to a break falls in the class above it.                                                                                                                  |
| `midpoint` | Makes the scale diverging, for change, margin or a gap to a target: one hue below the midpoint, another above, and with an odd number of classes a neutral middle class. Needs 4 or more classes; a quantile scale needs an even number. |

Sequential classes run from a pale to a dark step of one hue, and diverging ones from one hue
through grey to another; neither uses red and green. When regions share values so that two class
boundaries coincide, the classes merge rather than leave an empty colour in the legend.

## What it draws

- The regions coloured by class, with thin card-coloured borders. The US map boxes Alaska, Hawaii
  and Puerto Rico in insets and, where the card is wide enough for the text, labels the small
  north-eastern states and DC in a column to the right, each with a leader line and its colour
  swatch.
- On the world map, each country or territory too small for the map's scale (Singapore, Malta,
  Bahrain, Hong Kong, Réunion and others) that has rows is a dot at its location in its class
  colour, or hollow without a value, at 8 px with a 24 px tap target at every card width; the "No
  data" key then shows a hollow dot too. Where two tap targets overlap, the nearer dot takes the
  pointer. A dot's tooltip, bar list row and keyboard step are the same as a shape's. Antarctica is the only country the world map leaves out.
- A legend above the map: one swatch per class with every boundary labelled, and a crosshatched "No
  data" swatch.
- The bar list, highest value first, with the same numbers as the map.
- Hovering or tapping a region or a bar list row highlights both, and the tooltip names the region
  and gives its value, rank and, for a sum or a count, its share of the total. The arrow keys step
  through the regions in rank order, and a screen reader hears each one. Screen readers also get a
  summary and every region in a hidden table.
- A note under the map counts the rows that are not on it and names the values with the most ("Not
  on the map: 15 rows with Guam, Narnia.").

`hatchmark build --json` and `hatchmark check --json` carry the full match report under `maps`:
every distinct value of the region column, its rows, and the region it joined or why it joined none
(`outside` for a country outside `focus`).
A row counts once, when it passes the filters of one of the metrics `value` reads and falls inside
that metric's window on its own time column. So orders per session counts the rows of both sources,
and shipped per paid order counts a row shipped in the window even if it was ordered before it.

## Checks

| Code     | When                                                                                                                                                      | Fix                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `HM5040` | Warning. `value` is a sum or a count on a filled map, so the map mostly repeats population.                                                               | Set `shape: symbols`, or map a ratio such as revenue per customer.                   |
| `HM5044` | Warning. `shape: symbols` sized by a metric that does not add up, such as a ratio or an average.                                                          | Remove `shape` to colour the regions, or size by a sum or count.                     |
| `HM5045` | Build warning. A symbol map's metric is negative in some regions, which get no circle; the warning names them.                                            | Size by a metric that is zero or more.                                               |
| `HM2036` | Warning. `scale` on a symbol map, which has no colour classes.                                                                                            | Remove `scale`.                                                                      |
| `HM5041` | Build warning. Values match no region; the warning lists them with row counts and the closest regions.                                                    | Fix the values in the data or the source's SQL, or filter those rows out on purpose. |
| `HM5042` | Build warning. A value could name more than one region, such as "Congo" or "Korea".                                                                       | Use a code or the full name.                                                         |
| `HM5043` | Build warning. Values name regions the map does not draw, such as Guam on us-states or Antarctica.                                                        | Show them in a table or bar chart beside the map, or filter them out.                |
| `HM2057` | Error. `focus` names an unknown preset, or a country that matches none, could be several, or is listed twice.                                             | Use a listed preset, or an ISO code for the country.                                 |
| `HM2058` | Error. `focus` on a us-states map or a tile map.                                                                                                          | Remove `focus`, or on a us-states boundary map set `geo: world-countries`.           |
| `HM2033` | Error. `shape: tiles` on a geography without a tile layout (only us-states has one).                                                                      | Remove `shape`, or set `geo: us-states`.                                             |
| `HM2037` | Error. `shape: symbols` on `geo: us-counties`.                                                                                                            | Remove `shape` to colour the counties, or set `geo: us-states`.                      |
| `HM2034` | Warning. `tile` on a map that draws boundaries.                                                                                                           | Add `shape: tiles`, or remove `tile`.                                                |
| `HM2032` | Error. A threshold scale's midpoint leaves more classes on one side than the other.                                                                       | Make the midpoint the middle break, or put it inside the middle class.               |
| `HM3007` | Error. `breaks` without `type: threshold`, `classes` that disagree with `breaks`, or a diverging scale with too few or an odd number of quantile classes. | Follow the message.                                                                  |
| `HM5046` | Build warning. A threshold scale's breaks miss every value under a period or filter choice, so the map shows one colour there.                            | Use a quantile or linear scale, or set breaks that cover the filtered values.        |
| `HM3007` | Error. Both `value` and `values`, a metric listed twice in `values`, or `breaks` or `midpoint` with `values`.                                             | Follow the message.                                                                  |
| `HM3001` | Error. Neither `value` nor `values`.                                                                                                                      | Add one.                                                                             |
