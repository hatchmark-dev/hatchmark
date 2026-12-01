# Prompt

We're Juniper & Co., a home goods store that sells only online. I'd like one dashboard page the whole team can open every morning during the holiday season: marketing, merchandising and the founders. Keep it to a single page.

Show the last 90 days against the same days last year, with a way to switch to the last 30 days and to look at one marketing channel at a time. Up top I want revenue, orders, conversion rate and average order value, each with its change. Then I want to know which channels carried Black Friday week, where people fall out of the checkout funnel, which products sell best, and which states order the most once you account for how many people live there. Week is the grain we think in, but let people switch to days or months. Mark Black Friday on the channel chart.

The data is in `data/`:

- `sales_daily.csv`: date, channel, sessions, orders, revenue (USD, net of discounts, before returns), from September 2025.
- `funnel_daily.csv`: date, channel, step (Sessions, Viewed a product, Added to cart, Started checkout, Ordered), sessions.
- `state_orders.csv`: date, channel, state, orders, and the state's residents.
- `product_sales.csv`: date, product, category, units, revenue.

Conversion rate is orders divided by sessions. Card titles should say what the numbers show, not just name the chart.
