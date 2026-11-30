# Prompt

I run payments analytics at Meridian Pay, a card processor for merchants around the world. I need one dashboard page for our weekly business review and for the risk team, refreshed every hour.

Show the last 30 days against the 30 days before, with a last 7 days option, and let people narrow everything to one card network or to online or in-store payments. The headline numbers are payment volume, authorization rate, chargeback rate and number of payments. I want to see where volume comes from by card-issuing country on a world map, the daily volume next to the previous 30 days so Black Friday stands out, why payments get declined, whether bigger markets authorize better, and a table by region and country.

The data is in `data/`:

- `payments.csv`: a timestamp, region, card-issuing country, network (Visa, Mastercard, Amex), channel (Online, In store), payments attempted, payments approved, approved volume in USD, and chargebacks. Each complete day is one row per combination; today's rows cover the hours so far.
- `declines.csv`: timestamp, network, channel, decline reason and declined payments.
- `prior_volume.csv`: daily volume of the previous 30 days, dated 30 days later, by network and channel.

Authorization rate is approved payments divided by attempts, and chargeback rate is chargebacks divided by approved payments. Region and total rates must be recomputed from the counts, never averaged. Card titles should state the finding.
