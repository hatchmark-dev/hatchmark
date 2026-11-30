export interface Order {
  orderedAt: string;
  customerId: string;
  country: string;
  region: string;
  channel: string;
  status: string;
  cents: number;
}

export type Measure = (orders: readonly Order[]) => number;

export function parseOrders(csv: string): Order[] {
  const [header = "", ...rows] = csv.trimEnd().split("\n");
  const columns = header.split(",");
  const at = (name: string) => columns.indexOf(name);
  const index = {
    orderedAt: at("ordered_at"),
    customerId: at("customer_id"),
    country: at("country"),
    region: at("region"),
    channel: at("channel"),
    status: at("status"),
    amount: at("amount"),
  };
  return rows.map((row) => {
    const cells = row.split(",");
    return {
      orderedAt: cells[index.orderedAt] ?? "",
      customerId: cells[index.customerId] ?? "",
      country: cells[index.country] ?? "",
      region: cells[index.region] ?? "",
      channel: cells[index.channel] ?? "",
      status: cells[index.status] ?? "",
      cents: Math.round(Number(cells[index.amount]) * 100),
    };
  });
}

export function within(orders: readonly Order[], start: string, end: string): Order[] {
  return orders.filter((o) => o.orderedAt >= start && o.orderedAt < end);
}

const paid = (orders: readonly Order[]) => orders.filter((o) => o.status === "paid");

export const revenue: Measure = (orders) => paid(orders).reduce((s, o) => s + o.cents, 0) / 100;
export const paidOrders: Measure = (orders) => paid(orders).length;
export const payingCustomers: Measure = (orders) =>
  new Set(paid(orders).map((o) => o.customerId)).size;
export const refundRate: Measure = (orders) =>
  orders.length === 0 ? 0 : orders.filter((o) => o.status === "refunded").length / orders.length;

export function byColumn(
  orders: readonly Order[],
  column: "country" | "region" | "channel",
  measure: Measure,
): Map<string, number> {
  const groups = new Map<string, Order[]>();
  for (const order of orders) {
    const key = order[column];
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [order]);
    else group.push(order);
  }
  return new Map([...groups].map(([key, group]) => [key, measure(group)]));
}
