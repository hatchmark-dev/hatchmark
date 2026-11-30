# The Grid Report: America's power mix

A single-page story on how the United States makes its electricity, built from published U.S.
Energy Information Administration data.

It answers:

- How much of US electricity came from coal, natural gas, nuclear, wind and solar in 2025, and how
  has that changed since 2001?
- When did gas pass coal, and when did wind and solar together pass it?
- How fast is solar growing?
- Which states make the largest share of their power from wind and solar?

## Build

```sh
npx hatchmark build
npx hatchmark dev
```

## Data

`data/generation.csv` is real, public-domain data: annual net generation in megawatthours by state
and energy source, 2001–2025, for the total electric power industry, from the EIA's
[Net Generation by State by Type of Producer by Energy Source](https://www.eia.gov/electricity/data/state/)
(`annual_generation_state.xlsx`, State Historical Tables for 2025, released September 2026),
retrieved Nov 30, 2026. Small-scale rooftop solar is not in this table. Each year's rows are dated
December 31. Sources are grouped as Coal, Natural gas, Nuclear, Hydro (conventional), Wind, Solar
and Other (petroleum, other gases, biomass, geothermal and pumped storage).

To download the latest release and rewrite the file:

```sh
node examples/grid-report/fetch.ts
```

EIA revises past years, so a new download can change the numbers.
