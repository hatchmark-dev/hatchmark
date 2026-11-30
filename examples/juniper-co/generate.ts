import { mkdirSync, writeFileSync } from "node:fs";

let seed = 0;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function normal(): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

function jitter(sd: number): number {
  return Math.exp(sd * normal());
}

function poisson(lambda: number): number {
  const u = random();
  let k = 0;
  let p = Math.exp(-lambda);
  let cumulative = p;
  while (u > cumulative && k < 10 * lambda + 50) {
    k++;
    p *= lambda / k;
    cumulative += p;
  }
  return k;
}

function item<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new Error(`no item at ${index}`);
  return value;
}

type Window = { from: number; to: number };

const DAY = 86_400_000;
const START = Date.UTC(2025, 8, 1);
const DETAIL = Date.UTC(2026, 8, 1);
const END = Date.UTC(2026, 10, 29);
const PREVIOUS: Window = { from: START, to: Date.UTC(2025, 10, 29) };
const CURRENT: Window = { from: DETAIL, to: END };
const TARGET = {
  previous: { revenue: 5_620_000, aov: 86.29, conversion: 0.0269 },
  current: { revenue: 6_420_000, aov: 89.94, conversion: 0.029 },
};
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const inWindow = (t: number, w: Window): boolean => t >= w.from && t <= w.to;

const CHANNELS = [
  { name: "Paid search", share: 115, holiday: 1.84, conversion: 1.15 },
  { name: "Organic search", share: 100, holiday: 1.47, conversion: 0.9 },
  { name: "Email", share: 68, holiday: 4.25, conversion: 1.5 },
  { name: "Paid social", share: 58, holiday: 1.93, conversion: 0.7 },
  { name: "Direct", share: 50, holiday: 1.89, conversion: 1.2 },
  { name: "Affiliate", share: 25, holiday: 1.6, conversion: 1 },
] as const;

const STATES = [
  ["Alabama", 5158, 0.6],
  ["Alaska", 740, 0.9],
  ["Arizona", 7583, 0.95],
  ["Arkansas", 3089, 0.62],
  ["California", 39431, 1.15],
  ["Colorado", 5957, 1.62],
  ["Connecticut", 3675, 1.2],
  ["Delaware", 1051, 1],
  ["District of Columbia", 702, 1.38],
  ["Florida", 23372, 0.95],
  ["Georgia", 11180, 0.95],
  ["Hawaii", 1446, 1],
  ["Idaho", 2002, 1],
  ["Illinois", 12710, 1.1],
  ["Indiana", 6924, 0.8],
  ["Iowa", 3241, 0.9],
  ["Kansas", 2970, 0.9],
  ["Kentucky", 4588, 0.65],
  ["Louisiana", 4598, 0.6],
  ["Maine", 1405, 1.22],
  ["Maryland", 6263, 1.12],
  ["Massachusetts", 7137, 1.45],
  ["Michigan", 10140, 1],
  ["Minnesota", 5793, 1.3],
  ["Mississippi", 2943, 0.55],
  ["Missouri", 6245, 0.88],
  ["Montana", 1137, 1.05],
  ["Nebraska", 2005, 0.9],
  ["Nevada", 3268, 0.95],
  ["New Hampshire", 1410, 1.25],
  ["New Jersey", 9500, 1.1],
  ["New Mexico", 2130, 0.95],
  ["New York", 19868, 1.27],
  ["North Carolina", 11046, 1],
  ["North Dakota", 797, 0.9],
  ["Ohio", 11883, 0.85],
  ["Oklahoma", 4095, 0.62],
  ["Oregon", 4273, 1.43],
  ["Pennsylvania", 13079, 1.05],
  ["Rhode Island", 1112, 1.1],
  ["South Carolina", 5479, 0.85],
  ["South Dakota", 925, 0.9],
  ["Tennessee", 7227, 0.65],
  ["Texas", 31291, 0.95],
  ["Utah", 3504, 1.33],
  ["Vermont", 648, 1.18],
  ["Virginia", 8812, 1.1],
  ["Washington", 7958, 1.48],
  ["West Virginia", 1770, 0.6],
  ["Wisconsin", 5961, 1],
  ["Wyoming", 588, 0.95],
] as const;

const FEATURED = [
  ["Washed linen duvet cover", "Bedding", 140, 412, 0.64],
  ["Stoneware dinner set, 12 pc", "Kitchen", 150, 338, 0.12],
  ["Merino throw", "Living", 100, 296, 0.08],
  ["Linen sheet set", "Bedding", 120, 281, 0.58],
  ["Oak serving board", "Kitchen", 50, 194, -0.06],
  ["Wool area rug, 5 × 8 ft", "Living", 436, 188, 0.21],
  ["Ceramic table lamp", "Lighting", 150, 171, -0.14],
  ["Waffle bath towel set", "Bath", 65, 163, 0.03],
  ["Linen napkins, set of 4", "Kitchen", 30, 149, 0.41],
  ["Glass carafe", "Kitchen", 40, 132, -0.02],
  ["Cotton quilt, queen", "Bedding", 180, 127, 0.17],
  ["Brass candle holders", "Living", 40, 118, -0.09],
] as const;

const CATALOGUE = [
  ["Percale sheet set", "Bedding", 110],
  ["Flannel duvet cover", "Bedding", 120],
  ["Down alternative pillow", "Bedding", 45],
  ["Linen pillowcases, pair", "Bedding", 48],
  ["Wool blanket", "Bedding", 160],
  ["Sateen sheet set", "Bedding", 130],
  ["Waffle blanket", "Bedding", 95],
  ["Mattress topper", "Bedding", 190],
  ["Euro sham", "Bedding", 40],
  ["Turkish bath towel", "Bath", 28],
  ["Linen shower curtain", "Bath", 75],
  ["Cotton bath mat", "Bath", 38],
  ["Hand towel set", "Bath", 32],
  ["Cotton robe", "Bath", 90],
  ["Hammam towel", "Bath", 30],
  ["Teak bath caddy", "Bath", 45],
  ["Stone soap dish", "Bath", 18],
  ["Cast iron skillet", "Kitchen", 60],
  ["Enameled dutch oven", "Kitchen", 220],
  ["Chef's knife", "Kitchen", 95],
  ["Linen apron", "Kitchen", 42],
  ["Wooden spoon set", "Kitchen", 28],
  ["Stoneware mixing bowls", "Kitchen", 68],
  ["Copper measuring cups", "Kitchen", 36],
  ["Ceramic pour-over", "Kitchen", 34],
  ["Marble mortar and pestle", "Kitchen", 48],
  ["Linen tea towels, set of 3", "Kitchen", 30],
  ["Stoneware mugs, set of 4", "Dining", 48],
  ["Linen tablecloth", "Dining", 85],
  ["Glass tumblers, set of 6", "Dining", 42],
  ["Walnut salad servers", "Dining", 38],
  ["Ceramic serving platter", "Dining", 64],
  ["Wine glasses, set of 4", "Dining", 56],
  ["Flatware set, 20 pc", "Dining", 120],
  ["Stoneware pasta bowls", "Dining", 60],
  ["Rattan placemats, set of 4", "Dining", 32],
  ["Linen throw pillow", "Living", 55],
  ["Jute rug, 8 × 10 ft", "Living", 380],
  ["Velvet cushion", "Living", 48],
  ["Boucle ottoman", "Living", 260],
  ["Wool pouf", "Living", 140],
  ["Cotton throw blanket", "Living", 75],
  ["Arched wall mirror", "Living", 180],
  ["Linen sofa slipcover", "Living", 210],
  ["Rattan pendant light", "Lighting", 160],
  ["Brass floor lamp", "Lighting", 240],
  ["Linen lamp shade", "Lighting", 58],
  ["Glass lantern", "Lighting", 45],
  ["Ceramic wall sconce", "Lighting", 120],
  ["Beeswax taper candles", "Lighting", 18],
  ["Soy candle", "Lighting", 32],
  ["Brass desk lamp", "Lighting", 145],
  ["Stoneware vase", "Decor", 52],
  ["Woven wall hanging", "Decor", 85],
  ["Picture frame set", "Decor", 48],
  ["Dried flower bundle", "Decor", 36],
  ["Ceramic planter", "Decor", 44],
  ["Glass hurricane", "Decor", 38],
  ["Marble bookends", "Decor", 42],
  ["Linen storage basket", "Decor", 40],
  ["Teak side table", "Outdoor", 220],
  ["Outdoor seat cushion", "Outdoor", 65],
  ["Garden tool set", "Outdoor", 58],
  ["Terracotta planter", "Outdoor", 34],
  ["Wool picnic blanket", "Outdoor", 95],
  ["Citronella candle", "Outdoor", 26],
  ["Outdoor string lights", "Outdoor", 48],
  ["Acacia serving tray", "Outdoor", 46],
  ["Cotton hammock", "Outdoor", 150],
] as const;

const STEPS = ["Sessions", "Viewed a product", "Added to cart", "Started checkout", "Ordered"];
const MONTH = [0.82, 0.78, 0.85, 0.88, 0.92, 0.88, 0.85, 0.9, 1, 1.04, 1.1, 1.25];
const WEEKDAY = [1.08, 1.05, 0.97, 0.96, 0.96, 0.98, 1];
const HOLIDAY = new Map([
  [-3, 1.07],
  [-2, 1.14],
  [-1, 1.25],
  [0, 1.29],
  [1, 2.73],
  [2, 2],
  [3, 1.72],
  [4, 2.44],
  [5, 1.36],
]);

function thanksgiving(year: number): number {
  const first = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  return Date.UTC(year, 10, 1 + ((11 - first) % 7) + 21);
}

function holidayLift(t: number): number {
  const offset = Math.round((t - thanksgiving(new Date(t).getUTCFullYear())) / DAY);
  return HOLIDAY.get(offset) ?? 1;
}

function season(t: number): number {
  const date = new Date(t);
  const month = date.getUTCMonth();
  const base = item(MONTH, month);
  if (month === 10) {
    const thanks = new Date(thanksgiving(date.getUTCFullYear())).getUTCDate();
    return base + 0.14 * Math.min(1, date.getUTCDate() / thanks);
  }
  if (month === 11 && date.getUTCDate() > 22) return 0.85;
  return base;
}

function rawChannel(t: number, channel: (typeof CHANNELS)[number]): number {
  const lift = holidayLift(t);
  const weekday = item(WEEKDAY, new Date(t).getUTCDay());
  return channel.share * season(t) * weekday * (1 + (lift - 1) * channel.holiday);
}

const DAYS: number[] = [];
for (let t = START; t <= END; t += DAY) DAYS.push(t);
const MID_PREVIOUS = (PREVIOUS.from + PREVIOUS.to) / 2;
const MID_CURRENT = (CURRENT.from + CURRENT.to) / 2;
const progress = (t: number): number => (t - MID_PREVIOUS) / (MID_CURRENT - MID_PREVIOUS);
const between = (from: number, to: number, t: number): number => from * (to / from) ** progress(t);
const rawDay = (t: number): number => CHANNELS.reduce((sum, c) => sum + rawChannel(t, c), 0);
const rawSum = (w: Window): number =>
  DAYS.filter((t) => inWindow(t, w)).reduce((sum, t) => sum + rawDay(t), 0);

type Product = { name: string; category: string; price: number; revenue: number; growth: number };
const products: Product[] = FEATURED.map(([name, category, price, revenue, growth]) => ({
  name,
  category,
  price,
  revenue: revenue * 1000,
  growth,
}));
seed = 7;
const shuffled = CATALOGUE.map((entry) => ({ entry, order: random() })).sort(
  (a, b) => a.order - b.order,
);
shuffled.forEach(({ entry }, i) => {
  products.push({
    name: entry[0],
    category: entry[1],
    price: entry[2],
    revenue: 104_000 * 0.977 ** i * jitter(0.03),
    growth: -0.15 + 0.5 * random(),
  });
});

type ChannelDay = { revenue: number; orders: number; sessions: number };
type Day = { t: number; channels: ChannelDay[]; units: number[]; cents: number[] };

function simulate(scale: { previous: number; current: number }): Day[] {
  seed = 20261129;
  const days: Day[] = [];
  for (const t of DAYS) {
    const revenueTarget = between(scale.previous, scale.current, t) * rawDay(t);
    const aov = between(TARGET.previous.aov, TARGET.current.aov, t);
    const priceIndex = aov / TARGET.current.aov;
    const discount = holidayLift(t) > 1.5 ? 0.82 : 0.96;
    const years = (t - MID_CURRENT) / (365.25 * DAY);
    const weights = products.map((p) => p.revenue * ((1 + p.growth) / 1.142) ** years);
    const weightTotal = weights.reduce((sum, w) => sum + w, 0);
    const units: number[] = [];
    const cents: number[] = [];
    products.forEach((p, i) => {
      const unitCents = Math.round(p.price * priceIndex * discount * 100);
      const expected = (revenueTarget * item(weights, i)) / weightTotal / (unitCents / 100);
      const sold = poisson(expected);
      units.push(sold);
      cents.push(sold * unitCents);
    });
    const dayCents = cents.reduce((sum, c) => sum + c, 0);
    const shares = CHANNELS.map((c) => rawChannel(t, c) * jitter(0.05));
    const shareTotal = shares.reduce((sum, s) => sum + s, 0);
    let left = dayCents;
    const channelCents = shares.map((s, i) => {
      if (i === shares.length - 1) return left;
      const part = Math.floor((dayCents * s) / shareTotal);
      left -= part;
      return part;
    });
    const orders = channelCents.map((c) => Math.max(1, Math.round(c / 100 / (aov * jitter(0.03)))));
    const orderTotal = orders.reduce((sum, o) => sum + o, 0);
    const conversion = between(TARGET.previous.conversion, TARGET.current.conversion, t);
    const mix =
      CHANNELS.reduce((sum, c, i) => sum + item(orders, i) / c.conversion, 0) / orderTotal;
    const channels = CHANNELS.map((c, i) => {
      const channelOrders = item(orders, i);
      const sessions = Math.round(
        (channelOrders / (conversion * c.conversion * mix)) * jitter(0.02),
      );
      return { revenue: item(channelCents, i), orders: channelOrders, sessions };
    });
    days.push({ t, channels, units, cents });
  }
  return days;
}

function windowRevenue(days: Day[], w: Window): number {
  let cents = 0;
  for (const day of days) {
    if (!inWindow(day.t, w)) continue;
    for (const c of day.channels) cents += c.revenue;
  }
  return cents / 100;
}

const scale = {
  previous: TARGET.previous.revenue / rawSum(PREVIOUS),
  current: TARGET.current.revenue / rawSum(CURRENT),
};
let days = simulate(scale);
for (let pass = 0; pass < 6; pass++) {
  scale.previous *= TARGET.previous.revenue / windowRevenue(days, PREVIOUS);
  scale.current *= TARGET.current.revenue / windowRevenue(days, CURRENT);
  days = simulate(scale);
}

const money = (cents: number): string => (cents / 100).toFixed(2);
const sales = ["date,channel,sessions,orders,revenue"];
const funnel = ["date,channel,step,sessions"];
const states = ["date,channel,state,orders,residents"];
const productRows = ["date,product,category,units,revenue"];
const stateTotal = STATES.reduce((sum, [, population, reach]) => sum + population * reach, 0);

seed = 4242;
for (const day of days) {
  const date = iso(day.t);
  CHANNELS.forEach((channel, i) => {
    const c = item(day.channels, i);
    sales.push(`${date},${channel.name},${c.sessions},${c.orders},${money(c.revenue)}`);
  });
  if (day.t < DETAIL) continue;
  CHANNELS.forEach((channel, i) => {
    const c = item(day.channels, i);
    const checkout = Math.max(c.orders, Math.round((c.orders / 0.558) * jitter(0.03)));
    const cart = Math.max(checkout, Math.round((checkout / 0.41) * jitter(0.03)));
    const viewed = Math.min(c.sessions, Math.max(cart, Math.round((cart / 0.236) * jitter(0.03))));
    const counts = [c.sessions, viewed, cart, checkout, c.orders];
    STEPS.forEach((step, s) => {
      funnel.push(`${date},${channel.name},${step},${item(counts, s)}`);
    });
    const byState = STATES.map(() => 0);
    for (let o = 0; o < c.orders; o++) {
      let r = random() * stateTotal;
      let s = 0;
      for (; s < STATES.length - 1; s++) {
        const [, population, reach] = item(STATES, s);
        r -= population * reach;
        if (r < 0) break;
      }
      byState[s] = item(byState, s) + 1;
    }
    STATES.forEach(([state, population], s) => {
      const count = item(byState, s);
      if (count === 0) return;
      states.push(`${date},${channel.name},${state},${count},${population * 1000}`);
    });
  });
  products.forEach((p, i) => {
    const units = item(day.units, i);
    if (units === 0) return;
    const name = p.name.includes(",") ? `"${p.name}"` : p.name;
    productRows.push(`${date},${name},${p.category},${units},${money(item(day.cents, i))}`);
  });
}

const dir = new URL("data/", import.meta.url);
mkdirSync(dir, { recursive: true });
const write = (name: string, lines: string[]): void => {
  writeFileSync(new URL(name, dir), `${lines.join("\n")}\n`);
  console.log(`wrote ${lines.length - 1} rows to data/${name}`);
};
write("sales_daily.csv", sales);
write("funnel_daily.csv", funnel);
write("state_orders.csv", states);
write("product_sales.csv", productRows);
