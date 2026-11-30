# Cedar Valley Health: hospital capacity

A capacity page for a nine-hospital system's adult inpatient beds. It answers:

- How full are our staffed beds this quarter, and how far over the 85% ceiling are we?
- How long do admitted emergency patients wait for a bed, and how many have waited more than 4 hours?
- How many beds are staffed, and what changed since last quarter?
- On which days and at which hours do beds run out?
- Which hospitals run over the ceiling, and why does the system figure differ from a plain average of hospitals?

Occupancy is a bed-weighted ratio, occupied staffed bed-hours over staffed bed-hours, added up over hospitals and hours before dividing, so the system total is never an average of hospital rates.

## Build

```sh
npx hatchmark build
npx hatchmark dev
```

## Data

The census is an hourly count per hospital unit from July 1 to November 29, 2026, stored pre-aggregated:

- `data/census_daily.csv`: per day, hospital and population (adult or pediatric), staffed and occupied bed-hours, staffed beds at the end of the day, emergency admissions, their total minutes from arrival to a bed, and patients waiting more than 4 hours at the end of the day.
- `data/census_by_hour.csv` and `data/census_by_weekday.csv`: staffed and occupied bed-hours per month, hospital and population, by hour of the day and by day of the week.
- `data/occupancy_ceiling.csv`: the 85% occupancy ceiling per quarter and hospital.

The data is synthetic and holds no patient-level records. Regenerate it with:

```sh
node examples/cedar-valley-health/generate.ts
```
