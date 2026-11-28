export interface Tile {
  dashboard: string;
  caption: string;
}

export const HERO = "overview";

export const TILES: Tile[] = [
  { dashboard: "trend", caption: "A long-run trend, split by plan" },
  { dashboard: "countries", caption: "Where it happens, country by country" },
  { dashboard: "industries", caption: "A ranking with a long tail, top N of many" },
  { dashboard: "states", caption: "State by state, on one sequential scale" },
  { dashboard: "merchants", caption: "The headline figure and its last six months" },
  { dashboard: "regions", caption: "The numbers behind the story, with subtotals" },
];
