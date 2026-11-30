# Network operations dashboard

I run network operations at Ridgeline Freight. We move freight through 38 hubs across US metros, and I need one page my shift leads can check on their phones during the day. Times should be in Central.

It should answer, for today so far compared with the same hours last Monday: what share of shipments are on time against our 94% target, how many shipments are in transit, and how many exceptions we have (fewer is better). Then show where the late shipments are sitting on a US map, list the hubs with the lowest on-time rate today, and compare each big hub's shipments today with a typical day for that weekday. Let me flip to yesterday as well.

There's a winter storm along I-80 today, so I expect Denver, Chicago, Salt Lake City and Omaha to stand out. Titles should say what is happening, not just name the chart.

The data is one hourly table, `hub_hours`: hour, updated_at, hub, state, region, shipped, on_time, exceptions, late_open (late shipments still at the hub at that hour), in_transit (shipments in transit at that hour) and typical_shipped (the average for the same hour on the last 8 same weekdays). The last row of today is still filling and was updated at 2:32 PM.
