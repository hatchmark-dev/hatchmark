# Harbor Hotels: hotel portfolio

A portfolio view for a hotel group with three brands (Harbor Reserve, Harbor Hotels and Harbor Stay) and 60 hotels in 18 countries. One page answers:

- How RevPAR, average daily rate, occupancy and room revenue moved against the year before.
- Where the room revenue comes from.
- How the brands compare on RevPAR.
- How the coming weeks are booking against the same point last year.
- Which countries and hotels lead on RevPAR, with subtotals that recompute every ratio from rooms and revenue.

The header filters by brand and region, and every block follows them.

## Build it

```sh
npx hatchmark build
npx hatchmark dev
```

The period is fixed to data through November 29, 2026, so every build gives the same page.

## Data

The data is synthetic, from a seeded generator.

| File                    | Rows                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `data/hotel_weeks.csv`  | Rooms available, rooms sold and room revenue per hotel and week, for two years                         |
| `data/hotels.csv`       | Each hotel with its brand, city, country, region and room count                                        |
| `data/booking_pace.csv` | Rooms on the books for the next 13 arrival weeks, the same point last year and last year's final count |

RevPAR, ADR and occupancy are ratio metrics, so every total and subtotal divides summed revenue by summed rooms instead of averaging hotels.

Regenerate it with:

```sh
node examples/harbor-hotels/generate.ts
```
