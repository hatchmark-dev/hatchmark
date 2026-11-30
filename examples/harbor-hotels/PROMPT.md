# Request

Please build a hotel portfolio dashboard for the Harbor Hotels commercial team. Revenue managers and the regional directors look at it every Monday to see how the portfolio did over the last 12 months and what the next few weeks look like.

Lead with RevPAR, ADR, occupancy and room revenue against the year before, with a small trend for each. Then show where room revenue comes from on a world map, how our three brands (Harbor Reserve, Harbor Hotels, Harbor Stay) compare on RevPAR, and how the next 13 arrival weeks are booking compared with the same point last year and with last year's final occupancy. Finish with a table by country and hotel.

RevPAR, ADR and occupancy must be computed from rooms and revenue at every level: a country or brand figure divides its summed revenue by its summed rooms, never an average of hotels. Readers should be able to filter by brand and by region (Americas, Europe, Asia Pacific). Card titles should state what the numbers show.

The data is in CSV files under `data/`: weekly rooms available, rooms sold and room revenue per hotel (`hotel_weeks`), the hotel list with brand, city, country, region and rooms (`hotels`), and the booking pace for the coming weeks (`booking_pace`). Amounts are in USD; head office is in New York.
