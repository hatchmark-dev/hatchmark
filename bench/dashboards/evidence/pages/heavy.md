---
title: Global sales, detailed
---

Orders from every market over the last 12 months.

```sql regions
select distinct region from orders.orders order by region
```

<Dropdown name=region data={regions} value=region title="Region" defaultValue="%">
  <DropdownOption value="%" valueLabel="All regions"/>
</Dropdown>

```sql kpi_revenue
select sum(case when status = 'paid' then amount end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
```

<BigValue data={kpi_revenue} value=value title="Revenue" fmt=usd1m/>

```sql kpi_orders
select count(case when status = 'paid' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
```

<BigValue data={kpi_orders} value=value title="Orders" fmt=num0/>

```sql kpi_aov
select sum(case when status = 'paid' then amount end) / count(case when status = 'paid' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
```

<BigValue data={kpi_aov} value=value title="Average order value" fmt=usd2/>

```sql kpi_refund_rate
select count(case when status = 'refunded' then 1 end) / count(*) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
```

<BigValue data={kpi_refund_rate} value=value title="Refund rate" fmt=pct1/>

```sql kpi_placed
select count(*) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
```

<BigValue data={kpi_placed} value=value title="Placed orders" fmt=num0/>

```sql kpi_refunded
select count(case when status = 'refunded' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
```

<BigValue data={kpi_refunded} value=value title="Refunded orders" fmt=num0/>

```sql line_revenue_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, sum(case when status = 'paid' then amount end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<LineChart data={line_revenue_by_region} x=month y=value series=region title="Revenue by month, by region" yFmt=usd0k/>

```sql line_orders_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, count(case when status = 'paid' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<LineChart data={line_orders_by_region} x=month y=value series=region title="Orders by month, by region" yFmt=num0/>

```sql line_placed_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, count(*) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<LineChart data={line_placed_by_region} x=month y=value series=region title="Placed orders by month, by region" yFmt=num0/>

```sql line_customers_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, count(distinct case when status = 'paid' then customer_id end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<LineChart data={line_customers_by_region} x=month y=value series=region title="Paying customers by month, by region" yFmt=num0/>

```sql area_revenue_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, sum(case when status = 'paid' then amount end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<AreaChart data={area_revenue_by_region} x=month y=value series=region title="Revenue by month, stacked by region" yFmt=usd0k/>

```sql area_orders_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, count(case when status = 'paid' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<AreaChart data={area_orders_by_region} x=month y=value series=region title="Orders by month, stacked by region" yFmt=num0/>

```sql area_placed_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, count(*) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<AreaChart data={area_placed_by_region} x=month y=value series=region title="Placed orders by month, stacked by region" yFmt=num0/>

```sql area_refunded_by_region
select date_trunc('month', ordered_at::timestamp) as month, region, count(case when status = 'refunded' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by month, region
```

<AreaChart data={area_refunded_by_region} x=month y=value series=region title="Refunded orders by month, stacked by region" yFmt=num0/>

```sql bar_revenue_by_channel
select channel, sum(case when status = 'paid' then amount end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
```

<BarChart data={bar_revenue_by_channel} x=channel y=value swapXY=true title="Revenue by channel" yFmt=usd0k/>

```sql bar_orders_by_channel
select channel, count(case when status = 'paid' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
```

<BarChart data={bar_orders_by_channel} x=channel y=value swapXY=true title="Orders by channel" yFmt=num0/>

```sql bar_placed_by_channel
select channel, count(*) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
```

<BarChart data={bar_placed_by_channel} x=channel y=value swapXY=true title="Placed orders by channel" yFmt=num0/>

```sql bar_refunded_by_channel
select channel, count(case when status = 'refunded' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
```

<BarChart data={bar_refunded_by_channel} x=channel y=value swapXY=true title="Refunded orders by channel" yFmt=num0/>

```sql bar_revenue_by_region
select region, sum(case when status = 'paid' then amount end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
```

<BarChart data={bar_revenue_by_region} x=region y=value swapXY=true title="Revenue by region" yFmt=usd0k/>

```sql bar_orders_by_region
select region, count(case when status = 'paid' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
```

<BarChart data={bar_orders_by_region} x=region y=value swapXY=true title="Orders by region" yFmt=num0/>

```sql bar_revenue_by_country
select country, sum(case when status = 'paid' then amount end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
limit 8
```

<BarChart data={bar_revenue_by_country} x=country y=value swapXY=true title="Top 8 countries by revenue" yFmt=usd0k/>

```sql bar_orders_by_country
select country, count(case when status = 'paid' then 1 end) as value
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by value desc
limit 8
```

<BarChart data={bar_orders_by_country} x=country y=value swapXY=true title="Top 8 countries by orders" yFmt=num0/>

```sql table_by_country
select
  country,
  sum(case when status = 'paid' then amount end) as revenue,
  count(case when status = 'paid' then 1 end) as orders,
  sum(case when status = 'paid' then amount end) / count(case when status = 'paid' then 1 end) as aov,
  count(distinct case when status = 'paid' then customer_id end) as customers
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by revenue desc
limit 15
```

<DataTable data={table_by_country} title="Top countries by revenue" rows=15>
  <Column id=country/>
  <Column id=revenue fmt=usd0/>
  <Column id=orders fmt=num0/>
  <Column id=aov title="Average order value" fmt=usd2/>
  <Column id=customers fmt=num0/>
</DataTable>

```sql table_by_channel
select
  channel,
  sum(case when status = 'paid' then amount end) as revenue,
  count(case when status = 'paid' then 1 end) as orders,
  sum(case when status = 'paid' then amount end) / count(case when status = 'paid' then 1 end) as aov,
  count(case when status = 'refunded' then 1 end) / count(*) as refund_rate
from orders.orders
where ordered_at >= '2025-11-01' and ordered_at < '2026-11-01'
  and region like '${inputs.region.value}'
group by all
order by revenue desc
limit 6
```

<DataTable data={table_by_channel} title="Channels by revenue" rows=6>
  <Column id=channel/>
  <Column id=revenue fmt=usd0/>
  <Column id=orders fmt=num0/>
  <Column id=aov title="Average order value" fmt=usd2/>
  <Column id=refund_rate title="Refund rate" fmt=pct1/>
</DataTable>
