import type { MapData, MapMatch, MetricInfo } from "@hatchmark/render/compiler/dashboard-data.js";
import { classOf, type MapScaleSpec, mapScale } from "@hatchmark/render/compiler/map-scale.js";
import { insetOf } from "@hatchmark/render/geo/insets.js";
import { SPLIT_FROM } from "@hatchmark/render/geo/world-parts.js";
import { mapFocus } from "../src/geo/focus-presets.js";
import "../src/geo/counties.js";
import { GEOGRAPHY_DATA, regionName } from "../src/geo/index.js";
import type { GeographyId } from "../src/spec/index.js";
import { COUNTY_SAMPLE } from "./county-sample.js";
import { dashboard, METRICS, OCT } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

const MAP_METRICS: Record<string, MetricInfo> = {
  revenue_per_customer: {
    name: "revenue_per_customer",
    label: "Revenue per customer",
    format: { type: "currency", currency: "USD", decimals: 2 },
    better: "up",
  },
  conversion_rate: {
    name: "conversion_rate",
    label: "Conversion rate",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  revenue_growth: {
    name: "revenue_growth",
    label: "Revenue growth",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  payment_volume: {
    name: "payment_volume",
    label: "Payment volume",
    format: { type: "currency", currency: "USD", compact: true },
    better: "up",
  },
  auth_rate: {
    name: "auth_rate",
    label: "Authorization rate",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  chargeback_rate: {
    name: "chargeback_rate",
    label: "Chargeback rate",
    format: { type: "percent", decimals: 2 },
    better: "down",
  },
  card_transactions: {
    name: "card_transactions",
    label: "Card transactions",
    format: { type: "number", compact: true },
    better: "up",
  },
  net_new_arr: {
    name: "net_new_arr",
    label: "Net new ARR",
    format: { type: "currency", currency: "USD", compact: true },
    better: "up",
  },
  unemployment_rate: {
    name: "unemployment_rate",
    label: "Unemployment rate",
    format: { type: "percent", decimals: 1 },
    better: "down",
  },
  unemployment_change: {
    name: "unemployment_change",
    label: "Change in unemployment rate since 2019",
    format: { type: "percent", decimals: 1 },
    better: "down",
  },
  median_household_income: {
    name: "median_household_income",
    label: "Median household income",
    format: { type: "currency", currency: "USD", decimals: 0 },
    better: "up",
  },
  churn_change: {
    name: "churn_change",
    label: "Change in churn rate",
    format: { type: "percent", decimals: 1 },
    better: "down",
  },
  margin_vs_target: {
    name: "margin_vs_target",
    label: "Margin vs target",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  average_order_cad: {
    name: "average_order_cad",
    label: "Average order value",
    format: { type: "currency", currency: "CAD", decimals: 2 },
    better: "up",
  },
  revenue_gbp: {
    name: "revenue_gbp",
    label: "Revenue",
    format: { type: "currency", currency: "GBP", compact: true },
    better: "up",
  },
  average_order_eur: {
    name: "average_order_eur",
    label: "Average order value",
    format: { type: "currency", currency: "EUR", decimals: 2 },
    better: "up",
  },
  revenue_aud: {
    name: "revenue_aud",
    label: "Revenue",
    format: { type: "currency", currency: "AUD", compact: true },
    better: "up",
  },
  payment_volume_inr: {
    name: "payment_volume_inr",
    label: "Payment volume",
    format: { type: "currency", currency: "INR", compact: true },
    better: "up",
  },
  instant_payment_share: {
    name: "instant_payment_share",
    label: "Share of payments by Pix",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  revenue_per_customer_jpy: {
    name: "revenue_per_customer_jpy",
    label: "Revenue per customer",
    format: { type: "currency", currency: "JPY", decimals: 0 },
    better: "up",
  },
};

const noise = (id: string, salt: number) => {
  let h = 2166136261 ^ salt;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 10_000) / 5_000 - 1;
};

const STATE_WEIGHT: Record<string, number> = {
  CA: 39,
  TX: 30,
  FL: 22,
  NY: 20,
  PA: 13,
  IL: 12.5,
  OH: 11.8,
  GA: 11,
  NC: 10.8,
  MI: 10,
};

const COLUMNS: Record<GeographyId, string> = {
  "us-states": "state",
  "us-counties": "county_fips",
  "world-countries": "country",
  "canada-provinces": "province",
  "uk-nations": "nation",
  "uk-regions": "region",
  "germany-states": "state",
  "france-regions": "region",
  "australia-states": "state",
  "india-states": "state",
  "brazil-states": "state",
  "mexico-states": "state",
  "japan-prefectures": "prefecture",
};

interface Spec {
  id: string;
  title: string;
  geo: GeographyId;
  metric: string;
  value: (id: string) => number | null;
  scale?: MapScaleSpec;
  additive?: boolean;
  pair?: "bars" | "none";
  span?: number;
  extra?: MapMatch[];
  skip?: string[];
  only?: number;
  empty?: boolean;
  tile?: "square" | "hex";
  symbols?: boolean;
  focus?: string | string[];
  hiddenInsets?: string[];
}

function block(s: Spec): MapData {
  const geography = GEOGRAPHY_DATA[s.geo];
  const focus = mapFocus(s);
  const ids = geography.regions
    .map((r) => r.id)
    .filter((id) => focus === undefined || (focus.ids.includes(id) && !(id in SPLIT_FROM)))
    .filter((id, i) => !(s.skip ?? []).includes(id) && (s.only === undefined || i % s.only === 0))
    .filter((id) => !(s.hiddenInsets ?? []).includes(insetOf(s.geo, id) ?? ""));
  const raw = s.empty ? [] : ids.map((id) => ({ id, value: s.value(id) }));
  const values = raw.flatMap((r) => (r.value === null ? [] : [r.value]));
  const scale = mapScale(values, s.scale);
  const total = s.additive
    ? values.reduce((t, v) => t + v, 0)
    : values.length === 0
      ? null
      : values.reduce((t, v) => t + v, 0) / values.length;
  const regions = raw
    .sort(
      (a, b) =>
        (b.value ?? Number.NEGATIVE_INFINITY) - (a.value ?? Number.NEGATIVE_INFINITY) ||
        a.id.localeCompare(b.id),
    )
    .map((r) => {
      if (r.value === null) return { id: r.id, value: null };
      const value = r.value;
      return {
        id: r.id,
        value,
        rank: values.filter((v) => v > value).length + 1,
        ...(s.additive && total ? { share: value / total } : {}),
        class: classOf(value, scale.breaks),
      };
    });
  return {
    type: "map",
    id: s.id,
    title: s.title,
    span: s.span ?? 12,
    geo: s.geo,
    ...(focus === undefined ? {} : { focus }),
    ...(s.tile === undefined ? {} : { shape: "tiles" as const, tile: s.tile }),
    ...(s.symbols ? { shape: "symbols" as const } : {}),
    metric: s.metric,
    column: COLUMNS[s.geo],
    pair: s.pair ?? "bars",
    regions,
    total,
    additive: s.additive ?? false,
    scale,
    match: [
      ...regions.map((r) => ({
        key: r.id,
        region: r.id,
        rows: 40 + Math.round(noise(r.id, 9) * 30 + 30),
        value: r.value,
      })),
      ...(s.extra ?? []),
    ],
    window: OCT,
    ...(s.empty ? { empty: "no_data" as const } : {}),
    ...(s.hiddenInsets === undefined ? {} : { hiddenInsets: s.hiddenInsets }),
  };
}

function switching(s: Spec, values: Pick<Spec, "metric" | "value" | "additive">[]): MapData {
  const views = values.map((v) => block({ ...s, ...v }));
  const first = views[0] as MapData;
  return {
    ...first,
    values: views.map(({ metric, regions, total, additive, scale, window, match }) => ({
      metric,
      regions,
      total,
      additive,
      scale,
      ...(window === undefined ? {} : { window }),
      match,
    })),
  };
}

function untitled(data: MapData): MapData {
  const { title: _, ...rest } = data;
  return rest;
}

const map = (variant: string, title: string, s: Spec, shown = block(s)): GalleryVariant => {
  const data = dashboard(variant, title, [shown]);
  return {
    component: "map",
    variant,
    title,
    data: { ...data, metrics: { ...METRICS, ...MAP_METRICS } },
  };
};

const rpc = (id: string) =>
  Math.round((92 + noise(id, 1) * 38 + (id === "DC" ? 60 : 0)) * 100) / 100;
const conversion = (id: string) => Math.round((0.028 + noise(id, 2) * 0.016) * 10_000) / 10_000;
const growth = (id: string) => Math.round(noise(id, 3) * 0.18 * 1000) / 1000;
const PAYMENT_WEIGHT: Record<string, number> = {
  USA: 420,
  GBR: 96,
  DEU: 88,
  JPN: 74,
  FRA: 61,
  CAN: 55,
  BRA: 47,
  AUS: 41,
  MEX: 33,
  IND: 31,
  ESP: 29,
  ITA: 27,
  NLD: 24,
  KOR: 22,
  SWE: 14,
};
const PAYMENT_COUNTRIES = Object.keys(PAYMENT_WEIGHT);
const paymentVolume = (id: string) =>
  Math.round((PAYMENT_WEIGHT[id] ?? 1.2 + Math.abs(noise(id, 6)) * 9) * 1_000_000);
const authRate = (id: string) =>
  Math.round(((PAYMENT_COUNTRIES.includes(id) ? 0.93 : 0.885) + noise(id, 7) * 0.035) * 10_000) /
  10_000;
const chargebackRate = (id: string) =>
  Math.round(
    ((PAYMENT_COUNTRIES.includes(id) ? 0.0042 : 0.0071) + noise(id, 8) * 0.0032) * 100_000,
  ) / 100_000;
const PAYMENT_VALUES = [
  { metric: "payment_volume", value: paymentVolume, additive: true },
  { metric: "auth_rate", value: authRate },
  { metric: "chargeback_rate", value: chargebackRate },
];
const PAYMENTS_MAP: Spec = {
  id: "map_payments",
  title: "Where card payments come from",
  geo: "world-countries",
  metric: "payment_volume",
  value: paymentVolume,
  span: 12,
  extra: [{ key: "Hong Kong SAR", region: null, rows: 118, value: 2_140_000 }],
};

const ARAB_LEAGUE = [
  "DZA",
  "BHR",
  "COM",
  "DJI",
  "EGY",
  "IRQ",
  "JOR",
  "KWT",
  "LBN",
  "LBY",
  "MRT",
  "MAR",
  "OMN",
  "PSE",
  "QAT",
  "SAU",
  "SOM",
  "SDN",
  "SYR",
  "TUN",
  "ARE",
  "YEM",
];
const outside = (rows: [string, number][]): MapMatch[] =>
  rows.map(([key, n]) => ({ key, region: null, outside: true, rows: n, value: null }));

const stateRevenue = (id: string) =>
  Math.round((STATE_WEIGHT[id] ?? 1.5 + Math.abs(noise(id, 4)) * 7) * 41_000);
const stateNetNewArr = (id: string) =>
  Math.round(((STATE_WEIGHT[id] ?? 2) * 0.6 + noise(id, 10) * 3 - 0.6) * 12_000);
const transactions = (id: string) => Math.round(paymentVolume(id) / (62 + noise(id, 11) * 18));
const SYMBOL_PAYMENTS: Spec = {
  ...PAYMENTS_MAP,
  id: "map_payments_symbols_switch",
  symbols: true,
};

const COUNTIES = new Map(COUNTY_SAMPLE.map(([fips, ...values]) => [fips, values]));
const percent = (v: number | null | undefined) =>
  v === null || v === undefined ? null : Math.round(v * 10) / 1000;
const unemployment = (id: string) => percent(COUNTIES.get(id)?.[1]);
const unemploymentChange = (id: string) => {
  const [before, after] = COUNTIES.get(id) ?? [];
  return before === null || before === undefined || after === null || after === undefined
    ? null
    : percent(after - before);
};
const income = (id: string) => COUNTIES.get(id)?.[2] ?? null;
const withoutRows = (value: (id: string) => number | null) =>
  GEOGRAPHY_DATA["us-counties"].regions.flatMap((r) => (value(r.id) === null ? [r.id] : []));
const SOUTH_CENTRAL = ["05", "22", "35", "40", "48"];
const southCentral = (id: string) => (SOUTH_CENTRAL.includes(id.slice(0, 2)) ? income(id) : null);
const RETIRED_ROWS: MapMatch[] = COUNTY_SAMPLE.flatMap(([fips, , rate]) =>
  rate !== null && GEOGRAPHY_DATA["us-counties"].notDrawn.some((n) => n.id === fips)
    ? [
        {
          key: regionName("us-counties", fips) ?? fips,
          region: null,
          rows: 12,
          value: percent(rate),
        },
      ]
    : [],
);

const UK_PEOPLE: Record<string, number> = {
  "GB-ENG": 57.1,
  "GB-SCT": 5.5,
  "GB-WLS": 3.1,
  "GB-NIR": 1.9,
};
const AUSTRALIA_PEOPLE: Record<string, number> = {
  "AU-NSW": 8.3,
  "AU-VIC": 6.8,
  "AU-QLD": 5.5,
  "AU-WA": 2.9,
  "AU-SA": 1.9,
  "AU-TAS": 0.57,
  "AU-ACT": 0.47,
  "AU-NT": 0.25,
};
const INDIA_PEOPLE: Record<string, number> = {
  "IN-UP": 240,
  "IN-BR": 130,
  "IN-MH": 126,
  "IN-WB": 100,
  "IN-MP": 87,
  "IN-RJ": 81,
  "IN-TN": 77,
  "IN-GJ": 71,
  "IN-KA": 68,
  "IN-AP": 53,
  "IN-OD": 46,
  "IN-JH": 39,
  "IN-TS": 38,
  "IN-AS": 36,
  "IN-KL": 35,
  "IN-PB": 31,
  "IN-CG": 30,
  "IN-HR": 30,
  "IN-DL": 21,
  "IN-JK": 13.6,
  "IN-UK": 11.6,
  "IN-HP": 7.5,
  "IN-TR": 4.1,
  "IN-ML": 3.4,
  "IN-MN": 3.2,
  "IN-NL": 2.2,
  "IN-GA": 1.6,
  "IN-AR": 1.6,
  "IN-PY": 1.6,
  "IN-MZ": 1.2,
  "IN-CH": 1.2,
  "IN-SK": 0.69,
  "IN-DH": 0.6,
  "IN-AN": 0.4,
  "IN-LA": 0.3,
  "IN-LD": 0.07,
};
const spend = (people: Record<string, number>, perHead: number, salt: number) => (id: string) =>
  Math.round((people[id] ?? 0) * perHead * (1 + noise(id, salt) * 0.25));
const around = (base: number, spread: number, salt: number, decimals: number) => (id: string) =>
  Math.round((base + noise(id, salt) * spread) * 10 ** decimals) / 10 ** decimals;
const notOnMap = (rows: [key: string, rows: number, value: number][]): MapMatch[] =>
  rows.map(([key, n, value]) => ({ key, region: null, rows: n, value }));

export const MAPS: GalleryVariant[] = [
  map("map-us-rate", "US states: revenue per customer, quantile, 5 classes", {
    id: "map_us_rate",
    title: "Revenue per customer by state",
    geo: "us-states",
    metric: "revenue_per_customer",
    value: rpc,
    skip: ["WY", "ND"],
  }),
  map("map-world-rate", "World: conversion rate, quantile, 5 classes, with values not on the map", {
    id: "map_world_rate",
    title: "Conversion rate by country",
    geo: "world-countries",
    metric: "conversion_rate",
    value: conversion,
    only: 2,
    extra: [
      { key: "Congo", region: null, rows: 31, value: 0.018 },
      { key: "Untited Kingdom", region: null, rows: 6, value: 0.022 },
    ],
  }),
  map("map-us-diverging", "Diverging threshold: revenue growth, midpoint 0, 6 classes", {
    id: "map_us_growth",
    title: "Revenue growth vs last year by state",
    geo: "us-states",
    metric: "revenue_growth",
    value: growth,
    scale: { type: "threshold", breaks: [-0.1, -0.03, 0, 0.03, 0.1], midpoint: 0 },
  }),
  map("map-world-diverging", "Diverging, odd classes: margin vs target, midpoint 0, 5 classes", {
    id: "map_world_margin",
    title: "Operating margin vs target by country",
    geo: "world-countries",
    metric: "margin_vs_target",
    value: (id) => Math.round(noise(id, 5) * 0.12 * 1000) / 1000,
    scale: { type: "threshold", breaks: [-0.06, -0.02, 0.02, 0.06], midpoint: 0 },
    only: 3,
  }),
  map(
    "map-us-diverging-down",
    "Diverging, lower is better: churn rate change, cuts take the good colour",
    {
      id: "map_us_churn",
      title: "Change in churn rate vs last year by state",
      geo: "us-states",
      metric: "churn_change",
      value: (id) => Math.round(noise(id, 11) * 0.02 * 1000) / 1000,
      scale: { type: "threshold", breaks: [-0.01, -0.003, 0.003, 0.01], midpoint: 0 },
    },
  ),
  map("map-us-sum", "A sum on a filled map mostly shows where people live; map a rate instead", {
    id: "map_us_sum",
    title: "Revenue by state",
    geo: "us-states",
    metric: "revenue",
    value: stateRevenue,
    additive: true,
    extra: [{ key: "Guam", region: null, rows: 12, value: 4_210 }],
  }),
  map(
    "map-us-no-territories",
    "Insets: no row ever names Puerto Rico, so its inset is left off; Alaska has rows but none this period, so it stays as No data",
    {
      id: "map_us_no_pr",
      title: "Revenue per customer by state",
      geo: "us-states",
      metric: "revenue_per_customer",
      value: rpc,
      skip: ["AK"],
      hiddenInsets: ["PR"],
    },
  ),
  map(
    "map-us-contiguous",
    "Insets: data for the lower 48 states and DC only, so no inset is drawn and the map takes their space",
    {
      id: "map_us_contiguous",
      title: "Revenue per customer by state",
      geo: "us-states",
      metric: "revenue_per_customer",
      value: rpc,
      hiddenInsets: ["AK", "HI", "PR"],
    },
  ),
  map("map-us-linear-alone", "Linear scale, 7 classes, map alone", {
    id: "map_us_linear",
    title: "Conversion rate by state",
    geo: "us-states",
    metric: "conversion_rate",
    value: conversion,
    scale: { type: "linear", classes: 7 },
    pair: "none",
  }),
  map("map-us-narrow", "Narrow card (span 6): the bar list moves under the map", {
    id: "map_us_narrow",
    title: "Revenue per customer by state",
    geo: "us-states",
    metric: "revenue_per_customer",
    value: rpc,
    span: 6,
    scale: { classes: 3 },
  }),
  map("map-us-tiles-square", "Tile grid, square tiles (recommended): every state the same size", {
    id: "map_us_tiles_square",
    title: "Revenue per customer by state",
    geo: "us-states",
    metric: "revenue_per_customer",
    value: rpc,
    skip: ["WY", "ND"],
    tile: "square",
  }),
  map("map-us-tiles-hex", "Tile grid, hex tiles: more neighbours touch", {
    id: "map_us_tiles_hex",
    title: "Revenue per customer by state",
    geo: "us-states",
    metric: "revenue_per_customer",
    value: rpc,
    skip: ["WY", "ND"],
    tile: "hex",
  }),
  map("map-us-tiles-narrow", "Tile grid on a narrow card (span 6), diverging", {
    id: "map_us_tiles_narrow",
    title: "Revenue growth vs last year by state",
    geo: "us-states",
    metric: "revenue_growth",
    value: growth,
    scale: { type: "threshold", breaks: [-0.1, -0.03, 0, 0.03, 0.1], midpoint: 0 },
    span: 6,
    tile: "square",
  }),
  map(
    "map-world-switch",
    "Metric switch: payment volume, authorization rate and chargeback rate, each on its own scale",
    PAYMENTS_MAP,
    switching(PAYMENTS_MAP, PAYMENT_VALUES),
  ),
  map(
    "map-world-switch-narrow",
    "Metric switch on a narrow card (span 6), untitled: the heading follows the metric",
    { ...PAYMENTS_MAP, id: "map_payments_narrow", span: 6 },
    untitled(switching({ ...PAYMENTS_MAP, id: "map_payments_narrow", span: 6 }, PAYMENT_VALUES)),
  ),
  map("map-us-symbols", "Symbols: revenue by state, a circle's area per state's total", {
    id: "map_us_symbols",
    title: "Revenue by state",
    geo: "us-states",
    metric: "revenue",
    value: stateRevenue,
    additive: true,
    symbols: true,
    skip: ["WY", "ND"],
    extra: [{ key: "Guam", region: null, rows: 12, value: 4_210 }],
  }),
  map("map-world-symbols", "Symbols: payment volume by country, with a value not on the map", {
    ...PAYMENTS_MAP,
    id: "map_world_symbols",
    additive: true,
    symbols: true,
  }),
  map(
    "map-world-symbols-switch",
    "Symbols with a metric switch: payment volume and card transactions, each sized on its own",
    SYMBOL_PAYMENTS,
    switching(SYMBOL_PAYMENTS, [
      { metric: "payment_volume", value: paymentVolume, additive: true },
      { metric: "card_transactions", value: transactions, additive: true },
    ]),
  ),
  map("map-us-symbols-narrow", "Symbols on a narrow card (span 6): smaller circles, three labels", {
    id: "map_us_symbols_narrow",
    title: "Revenue by state",
    geo: "us-states",
    metric: "revenue",
    value: stateRevenue,
    additive: true,
    symbols: true,
    span: 6,
  }),
  map("map-us-symbols-negative", "Symbols with negative values: those states get no circle", {
    id: "map_us_symbols_negative",
    title: "Net new ARR by state",
    geo: "us-states",
    metric: "net_new_arr",
    value: stateNetNewArr,
    additive: true,
    symbols: true,
    pair: "none",
  }),
  map("map-us-symbols-empty", "Symbols, empty period", {
    id: "map_us_symbols_empty",
    title: "Revenue by state",
    geo: "us-states",
    metric: "revenue",
    value: stateRevenue,
    additive: true,
    symbols: true,
    empty: true,
  }),
  map(
    "map-us-counties-rate",
    "US counties: unemployment rate 2023, quantile; the BLS still reports old Connecticut counties, which are listed as not on the map",
    {
      id: "map_us_counties_rate",
      title: "Unemployment rate by county, 2023",
      geo: "us-counties",
      metric: "unemployment_rate",
      value: unemployment,
      skip: withoutRows(unemployment),
      extra: RETIRED_ROWS,
    },
  ),
  map(
    "map-us-counties-diverging",
    "US counties, diverging threshold, map alone: change in unemployment rate since 2019",
    {
      id: "map_us_counties_change",
      title: "Change in unemployment rate, 2019 to 2023",
      geo: "us-counties",
      metric: "unemployment_change",
      value: unemploymentChange,
      skip: withoutRows(unemploymentChange),
      scale: { type: "threshold", breaks: [-0.015, -0.005, 0.005, 0.015], midpoint: 0 },
      pair: "none",
    },
  ),
  map(
    "map-us-counties-region",
    "US counties on a narrow card (span 6): data in five states only, the rest hatched",
    {
      id: "map_us_counties_region",
      title: "Median household income, South Central territory",
      geo: "us-counties",
      metric: "median_household_income",
      value: southCentral,
      skip: withoutRows(southCentral),
      span: 6,
      hiddenInsets: ["AK", "HI", "PR"],
    },
  ),
  map(
    "map-europe",
    "Region: the europe preset (UN M49), framed to the continent with Russia cut at the frame; Monaco has rows but no value, so its dot is hollow",
    {
      id: "map_europe",
      title: "Conversion rate across Europe",
      geo: "world-countries",
      metric: "conversion_rate",
      value: (id) => (id === "MCO" ? null : conversion(id)),
      focus: "europe",
      extra: outside([
        ["United States", 1_840],
        ["Canada", 312],
        ["Japan", 204],
      ]),
    },
  ),
  map("map-europe-narrow", "Region on a narrow card (span 6): EU27", {
    id: "map_eu27",
    title: "Revenue growth vs last year, EU27",
    geo: "world-countries",
    metric: "revenue_growth",
    value: growth,
    scale: { type: "threshold", breaks: [-0.1, -0.03, 0, 0.03, 0.1], midpoint: 0 },
    focus: "eu27",
    skip: ["AUT"],
    span: 6,
  }),
  map("map-europe-symbols", "Region with symbols: payment volume across the EU27", {
    id: "map_eu27_symbols",
    title: "Where card payments come from in the EU",
    geo: "world-countries",
    metric: "payment_volume",
    value: paymentVolume,
    additive: true,
    symbols: true,
    focus: "eu27",
  }),
  map("map-southeast-asia", "Region: south-eastern-asia, with Singapore drawn as a dot", {
    id: "map_sea",
    title: "Where card payments come from in Southeast Asia",
    geo: "world-countries",
    metric: "payment_volume",
    value: paymentVolume,
    additive: true,
    focus: "south-eastern-asia",
    extra: outside([["Australia", 410]]),
  }),
  map("map-latin-america", "Region: latin-america-and-the-caribbean, a tall frame", {
    id: "map_latam",
    title: "Authorization rate in Latin America",
    geo: "world-countries",
    metric: "auth_rate",
    value: authRate,
    focus: "latin-america-and-the-caribbean",
    extra: outside([
      ["United States", 2_310],
      ["Spain", 188],
    ]),
  }),
  map(
    "map-oceania",
    "Region: oceania; Heard Island and some islands of Micronesia and Polynesia are named under the map, not drawn",
    {
      id: "map_oceania",
      title: "Conversion rate in Oceania",
      geo: "world-countries",
      metric: "conversion_rate",
      value: conversion,
      focus: "oceania",
    },
  ),
  map(
    "map-arab-league",
    "Region from a list of countries: the 22 Arab League members, Bahrain as a dot, Comoros outside the frame",
    {
      id: "map_arab_league",
      title: "Chargeback rate across the Arab League",
      geo: "world-countries",
      metric: "chargeback_rate",
      value: chargebackRate,
      focus: ARAB_LEAGUE,
      extra: outside([
        ["Türkiye", 274],
        ["Iran", 51],
      ]),
    },
  ),
  map(
    "map-canada-provinces",
    "Canada: provinces and territories, quantile; Nunavut has no rows and is hatched",
    {
      id: "map_canada",
      title: "Average order value by province",
      geo: "canada-provinces",
      metric: "average_order_cad",
      value: around(86, 14, 21, 2),
      skip: ["CA-NU"],
    },
  ),
  map("map-uk-nations", "UK nations: a sum with shares of the total, 3 classes", {
    id: "map_uk_nations",
    title: "Revenue by nation",
    geo: "uk-nations",
    metric: "revenue_gbp",
    value: spend(UK_PEOPLE, 41_000, 22),
    additive: true,
    scale: { classes: 3 },
  }),
  map("map-uk-regions", "UK ITL1 regions: conversion rate, quantile, 5 classes", {
    id: "map_uk_regions",
    title: "Conversion rate by region",
    geo: "uk-regions",
    metric: "conversion_rate",
    value: conversion,
  }),
  map(
    "map-germany-states",
    "Germany: states, narrow card (span 6), with a value that is not a state",
    {
      id: "map_germany",
      title: "Average order value by state",
      geo: "germany-states",
      metric: "average_order_eur",
      value: around(74, 11, 23, 2),
      span: 6,
      extra: notOnMap([["Westfalen", 9, 71.4]]),
    },
  ),
  map(
    "map-france-regions",
    "France: regions with the overseas regions in insets, diverging; rows still on the pre-2016 regions are listed as not on the map",
    {
      id: "map_france",
      title: "Revenue growth vs last year by region",
      geo: "france-regions",
      metric: "revenue_growth",
      value: growth,
      scale: { type: "threshold", breaks: [-0.1, -0.03, 0, 0.03, 0.1], midpoint: 0 },
      extra: notOnMap([
        ["Alsace", 14, 0.021],
        ["Rhône-Alpes", 11, 0.048],
      ]),
    },
  ),
  map(
    "map-france-mainland",
    "Insets: data for mainland France and Corsica only, so the column of overseas insets is left off",
    {
      id: "map_france_mainland",
      title: "Revenue growth vs last year by region",
      geo: "france-regions",
      metric: "revenue_growth",
      value: growth,
      scale: { type: "threshold", breaks: [-0.1, -0.03, 0, 0.03, 0.1], midpoint: 0 },
      hiddenInsets: ["FR-971", "FR-972", "FR-973", "FR-974", "FR-976"],
    },
  ),
  map("map-australia-states", "Australia: states and territories, a sum, 4 classes", {
    id: "map_australia",
    title: "Revenue by state",
    geo: "australia-states",
    metric: "revenue_aud",
    value: spend(AUSTRALIA_PEOPLE, 52_000, 24),
    additive: true,
    scale: { classes: 4 },
  }),
  map(
    "map-india-states",
    "India: states and union territories, a sum; rows on the union territories merged in 2020 are listed as not on the map",
    {
      id: "map_india",
      title: "Payment volume by state",
      geo: "india-states",
      metric: "payment_volume_inr",
      value: spend(INDIA_PEOPLE, 3_400_000, 25),
      additive: true,
      extra: notOnMap([
        ["Daman and Diu", 6, 410_000],
        ["Dadra and Nagar Haveli", 4, 380_000],
      ]),
    },
  ),
  map("map-brazil-states", "Brazil: states, linear scale, 6 classes", {
    id: "map_brazil",
    title: "Share of payments by Pix, by state",
    geo: "brazil-states",
    metric: "instant_payment_share",
    value: around(0.41, 0.09, 26, 3),
    scale: { type: "linear", classes: 6 },
  }),
  map("map-mexico-states", "Mexico: states, map alone, quantile, 5 classes", {
    id: "map_mexico",
    title: "Conversion rate by state",
    geo: "mexico-states",
    metric: "conversion_rate",
    value: conversion,
    pair: "none",
  }),
  map("map-japan-prefectures", "Japan: prefectures with Okinawa in an inset, quantile", {
    id: "map_japan",
    title: "Revenue per customer by prefecture",
    geo: "japan-prefectures",
    metric: "revenue_per_customer_jpy",
    value: around(14_200, 2_600, 27, 0),
  }),
  map("map-japan-without-okinawa", "Insets: no row ever names Okinawa, so its inset is left off", {
    id: "map_japan_without_okinawa",
    title: "Revenue per customer by prefecture",
    geo: "japan-prefectures",
    metric: "revenue_per_customer_jpy",
    value: around(14_200, 2_600, 27, 0),
    hiddenInsets: ["JP-47"],
  }),
  map("map-world-empty", "Empty period", {
    id: "map_world_empty",
    title: "Conversion rate by country",
    geo: "world-countries",
    metric: "conversion_rate",
    value: conversion,
    empty: true,
  }),
];
