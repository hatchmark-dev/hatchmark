# The request

I run The Ledger, a newsroom that explains public data. We need a one-page explainer of the US job
market that we update every month when BLS publishes: readable by anyone, on a laptop or a phone.

The questions: what is the unemployment rate now, compared with last month, and how has it moved
since 2007, through the financial crisis and the pandemic? How many payroll jobs are there and how
many were added over the past year? Which states have the lowest and the highest unemployment, and
how many are at 5% or more? Which sectors are adding jobs and which are shrinking?

Lead with the national rate over time and put the three headline numbers in a column beside it.
Then a state tile map with each state's rate, the 12-month job change by sector, and a sector
table. Mark the two recessions and the 2025 shutdown on the rate chart, and take every number in a
title from the data. Say plainly that October 2025 has no household survey value, and end with the sources.

The data (all seasonally adjusted): `unemployment` (date, rate) is the monthly national rate from
January 2007; `state_unemployment` (date, state, rate) has every state and DC since January 2025;
`payrolls` (date, sector, jobs, jobs_year_ago, jobs_change) has the eleven CES supersectors since
January 2024 with the same month a year earlier. Use the West Coast theme with the fern palette.
