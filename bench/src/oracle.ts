import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { PERIOD_END, PERIOD_START } from "./dataset.ts";

export interface Expected {
  revenue: number;
  orders: number;
  aov: number;
  refundRate: number;
  topCountry: string;
}

export interface Oracle {
  rows: number;
  amountTotal: number;
  all: Expected;
  emea: Expected;
}

interface Tally {
  revenueCents: number;
  paid: number;
  refunded: number;
  placed: number;
  byCountry: Map<string, number>;
}

const empty = (): Tally => ({
  revenueCents: 0,
  paid: 0,
  refunded: 0,
  placed: 0,
  byCountry: new Map(),
});

function expected(tally: Tally): Expected {
  const [topCountry = ""] = [...tally.byCountry].sort((a, b) => b[1] - a[1])[0] ?? [];
  return {
    revenue: tally.revenueCents / 100,
    orders: tally.paid,
    aov: tally.revenueCents / 100 / tally.paid,
    refundRate: tally.refunded / tally.placed,
    topCountry,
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
    const [, orderedAt = "", , country = "", region = "", , , status = "", amount = "0"] =
      line.split(",");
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
      tally.byCountry.set(country, (tally.byCountry.get(country) ?? 0) + cents);
    }
  }
  return { rows, amountTotal: amountCents / 100, all: expected(all), emea: expected(emea) };
}
