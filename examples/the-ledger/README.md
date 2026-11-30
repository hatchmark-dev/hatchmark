# The Ledger: the US job market

A single-page explainer of the US job market from published U.S. Bureau of Labor Statistics data.

It answers:

- What is the unemployment rate, and how has it moved since 2007?
- How many payroll jobs are there, and how many were added over the past 12 months?
- Which states have the lowest and highest unemployment, and how many are at 5% or more?
- Which sectors added jobs over the past year, and which lost them?

## Build

```sh
npx hatchmark build
npx hatchmark dev
```

## Data

The files in `data/` are real, public-domain data from the BLS public API v1
(`api.bls.gov/publicAPI/v1`), retrieved Nov 30, 2026, all seasonally adjusted:

- `unemployment.csv`: the national unemployment rate, January 2007 to October 2026, from the
  Current Population Survey (series LNS14000000). October 2025 has no value: the household survey
  was not collected during the 2025 lapse in appropriations, so the chart shows a gap.
- `state_unemployment.csv`: unemployment rates of the 50 states and DC, January 2025 to October
  2026, from Local Area Unemployment Statistics (series `LASST` + state FIPS code +
  `0000000000003`). The latest month is preliminary.
- `payrolls.csv`: all employees by CES supersector (series `CES` + code + `01`), January 2024 to
  October 2026, with the same month a year earlier and the change between them.

Rates are stored as fractions (0.041 is 4.1%), jobs as people, and each month's rows are dated on
its last day. To download the latest releases and rewrite the files:

```sh
node examples/the-ledger/fetch.ts
```

The script makes six requests; the keyless API allows 25 a day.
