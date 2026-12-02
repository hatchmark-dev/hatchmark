/** Regions the world map draws inside another country's borders, keyed by id, with that country's id. */
export const SPLIT_FROM: Readonly<Record<string, string>> = {
  CYN: "CYP",
  SOL: "SOM",
};

/**
 * Territories the world map draws apart from their country, keyed by id, with that country's id: a
 * map with no rows of its own for one draws it as part of its country.
 */
export const OVERSEAS_OF: Readonly<Record<string, string>> = {
  GUF: "FRA",
  SJM: "NOR",
};
