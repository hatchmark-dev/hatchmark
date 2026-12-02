import type { MetricInfo, ScatterData } from "@hatchmark/render/compiler/dashboard-data.js";
import { COUNTY_GROWTH } from "./county-growth.js";
import { dashboard, METRICS, span } from "./fixtures.js";
import { colored } from "./scatter-colors.js";
import type { GalleryVariant } from "./variants.js";

const per1000 = (name: string, label: string): MetricInfo => ({
  name,
  label,
  format: { type: "number", decimals: 1 },
  better: "up",
});

const COUNTY_METRICS: Record<string, MetricInfo> = {
  natural_change: per1000("natural_change", "Natural change per 1,000 residents"),
  net_migration: per1000("net_migration", "Net migration per 1,000 residents"),
  population: {
    name: "population",
    label: "Population",
    format: { type: "number", compact: true },
    better: "neutral",
  },
};

const YEAR = span("2022-07-01", "2023-07-01");

const counties = (minPopulation: number, sized: boolean) =>
  COUNTY_GROWTH.filter(([, , , , population]) => population >= minPopulation)
    .map(([county, region, natural, migration, population]) => ({
      key: county,
      label: county,
      x: natural,
      y: migration,
      ...(sized ? { size: population } : {}),
      color: region,
    }))
    .sort((a, b) =>
      sized
        ? (b.size ?? 0) - (a.size ?? 0) || a.label.localeCompare(b.label)
        : b.y - a.y || a.label.localeCompare(b.label),
    );

const scatter = (variant: string, title: string, block: ScatterData): GalleryVariant => {
  const data = dashboard(variant, title, [block]);
  return {
    component: "scatter",
    variant,
    title,
    data: { ...data, metrics: { ...METRICS, ...COUNTY_METRICS } },
  };
};

export const SCATTER_COUNTIES: GalleryVariant[] = [
  scatter(
    "scatter-counties",
    "Thousands of points, drawn on a canvas: every US county, natural change against net migration",
    {
      type: "scatter",
      id: "scatter_counties",
      title: "Most counties grow by people moving in, not by births",
      span: 12,
      x: "natural_change",
      y: "net_migration",
      column: "county",
      color: "region",
      ...colored(counties(0, false)),
      window: YEAR,
    },
  ),
  scatter(
    "scatter-counties-sized",
    "Canvas bubbles on a narrow card: counties of 20,000 people or more, sized by population",
    {
      type: "scatter",
      id: "scatter_counties_sized",
      title: "Most of the largest counties lose people to moves",
      span: 6,
      x: "natural_change",
      y: "net_migration",
      size: "population",
      column: "county",
      color: "region",
      ...colored(counties(20_000, true)),
      window: YEAR,
    },
  ),
];
