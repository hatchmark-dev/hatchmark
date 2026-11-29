import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { PERIOD_END, PERIOD_START } from "./dataset.ts";
import type { HeavyOracle } from "./heavy.ts";

export interface Expected {
  revenue: number;
  orders: number;
  aov: number;
  refundRate: number;
  topCountry: { name: string; revenue: number; orders: number };
  channelRevenue: number[];
  monthlyRevenueByRegion: number[][];
}

export interface Oracle {
  rows: number;
  amountTotal: number;
  all: Expected;
  emea: Expected;
  heavy?: HeavyOracle;
}

interface Tally {
  revenueCents: number;
  paid: number;
  refunded: number;
  placed: number;
  byCountry: Map<string, { cents: number; orders: number }>;
  byChannel: Map<string, number>;
  byRegionMonth: Map<string, number[]>;
}

const empty = (): Tally => ({
  revenueCents: 0,
  paid: 0,
  refunded: 0,
  placed: 0,
  byCountry: new Map(),
  byChannel: new Map(),
  byRegionMonth: new Map(),
});

const MONTHS = 12;
const firstYear = Number(PERIOD_START.slice(0, 4));
const firstMonth = Number(PERIOD_START.slice(5, 7));
const monthIndex = (orderedAt: string) =>
  (Number(orderedAt.slice(0, 4)) - firstYear) * 12 + Number(orderedAt.slice(5, 7)) - firstMonth;

function expected(tally: Tally): Expected {
  const [name = "", top = { cents: 0, orders: 0 }] =
    [...tally.byCountry].sort((a, b) => b[1].cents - a[1].cents)[0] ?? [];
  return {
    revenue: tally.revenueCents / 100,
    orders: tally.paid,
    aov: tally.revenueCents / 100 / tally.paid,
    refundRate: tally.refunded / tally.placed,
    topCountry: { name, revenue: top.cents / 100, orders: top.orders },
    channelRevenue: [...tally.byChannel.values()].map((c) => c / 100).sort((a, b) => b - a),
    monthlyRevenueByRegion: [...tally.byRegionMonth]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([, months]) => months.map((c) => c / 100)),
  };
}

export async function computeOracle(csvPath: string): Promise<Oracle> {
  const all = empty();
  const emea = empty();
  let rows = 0;
  let amountCents = 0;
  let header = true;
  for await (const line of createInterface({ input: createReadStream(csvPath) })) {
    if (header) {
      header = false;
      continue;
    }
    if (line === "") continue;
    const [
      ,
      orderedAt = "",
      ,
      country = "",
      region = "",
      channel = "",
      ,
      status = "",
      amount = "0",
    ] = line.split(",");
    rows++;
    const cents = Math.round(Number(amount) * 100);
    amountCents += cents;
    if (orderedAt < PERIOD_START || orderedAt >= PERIOD_END) continue;
    for (const tally of region === "EMEA" ? [all, emea] : [all]) {
      tally.placed++;
      if (status === "refunded") tally.refunded++;
      if (status !== "paid") continue;
      tally.paid++;
      tally.revenueCents += cents;
      const byCountry = tally.byCountry.get(country) ?? { cents: 0, orders: 0 };
      byCountry.cents += cents;
      byCountry.orders++;
      tally.byCountry.set(country, byCountry);
      tally.byChannel.set(channel, (tally.byChannel.get(channel) ?? 0) + cents);
      const months = tally.byRegionMonth.get(region) ?? new Array<number>(MONTHS).fill(0);
      months[monthIndex(orderedAt)] = (months[monthIndex(orderedAt)] ?? 0) + cents;
      tally.byRegionMonth.set(region, months);
    }
  }
  return { rows, amountTotal: amountCents / 100, all: expected(all), emea: expected(emea) };
}
