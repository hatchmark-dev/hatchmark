# Ridgeline Freight: network operations

A phone-first operations page for a freight network of 38 hubs in US metros. It answers:

- Are we delivering on time today, and how far are we from the 94% target?
- How many shipments are in transit, and are exceptions piling up?
- Which hubs are running late right now, and where are they?
- Which hubs are under the target, and which are shipping less than on a typical day?

Today's figures run through 2:32 PM Central on Monday, November 30, 2026, and compare with the same hours of the Monday before. A period control switches to the full day before.

## Build

```sh
npx hatchmark build
npx hatchmark dev
```

## Data

`data/hub_hours.csv` holds one row per hub and hour for the last nine days: shipments that left the hub, those on time, exceptions, late shipments still at the hub, shipments in transit, and the typical count for that hour (the average of the same hour on the last 8 same weekdays). The data is synthetic: no real company, hub or shipment is described. Regenerate it with:

```sh
node examples/ridgeline-freight/generate.ts
```
