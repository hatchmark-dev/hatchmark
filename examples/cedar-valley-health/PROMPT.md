# Hospital capacity dashboard

I lead capacity planning at Cedar Valley Health, a system of nine hospitals with about 2,200 staffed adult inpatient beds. The executive team and the bed management office need one page that shows how full we are this quarter compared with the same weeks last quarter.

Our ceiling is 85% occupancy. Occupancy must be weighted by beds: occupied staffed bed-hours divided by staffed bed-hours, summed over hospitals before dividing. Please never average the hospitals' rates; our 612-bed medical center should count for more than an 80-bed community hospital, and I'd like the page to make that difference visible.

The page should show occupancy against the ceiling, how long admitted emergency patients wait for a bed, how many have waited more than 4 hours (compared with a week earlier), and how many beds are staffed, since two units closed for staffing this fall. Then: on which weekdays and at which hours beds run out, which hospitals run over the ceiling, and a table of beds, occupancy and emergency wait per hospital with a weighted total. Adult inpatient beds only. Titles should state the finding, and their numbers should come from the data.

The data has no patient-level records. Tables: `census_daily` (date, hospital, population, staffed_beds, staffed_bed_hours, occupied_bed_hours, ed_admissions, ed_wait_minutes, boarding_over_4h), `census_by_hour` and `census_by_weekday` (month, hospital, population, hour or weekday, staffed_bed_hours, occupied_bed_hours), and `occupancy_ceiling` (quarter, hospital, ceiling). Times are Mountain.
