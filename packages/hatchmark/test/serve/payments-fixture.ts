import { appendFile, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { toYaml } from "../yaml.js";
import { EXAMPLES } from "./built.js";

const roots: string[] = [];

const filters = (custom: boolean) => [
  {
    type: "period",
    id: "period",
    options: ["last_7_days", "last_30_days"],
    default: "last_30_days",
    custom,
  },
  { type: "select", id: "network", label: "Network", column: "network" },
  { type: "select", id: "channel", label: "Channel", column: "channel" },
];

const blocks = [
  { type: "kpi", id: "volume", metric: "payment_volume" },
  { type: "bar_list", id: "top_countries", metric: "payment_volume", by: "country", limit: 5 },
  {
    type: "bar",
    id: "auth_by_region",
    metrics: ["auth_rate"],
    by: "region",
    orientation: "horizontal",
  },
];

/** A payments dashboard whose country list and region bars both offer picks, under two selects. */
export const PICKS_DASHBOARD = {
  title: "Payments by country",
  period: { asOf: "2026-11-29", range: "last_30_days", compare: "previous_period" },
  filters: filters(false),
  blocks,
};

/** The same dashboard with custom date ranges. */
export const RANGES_DASHBOARD = { ...PICKS_DASHBOARD, filters: filters(true) };

/** The same dashboard with a map coloured by the region of each country. */
export const REGIONS_DASHBOARD = {
  ...PICKS_DASHBOARD,
  blocks: [
    ...blocks,
    {
      type: "map",
      id: "region_map",
      title: "Region of each issuing country",
      geo: "world-countries",
      region: "country",
      value: "region",
    },
  ],
};

/** The only day Iceland has payments in a payments project made with loneDay. */
export const LONE_DAY = "2026-11-25";

/**
 * The meridian-pay example with the picks, ranges and regions dashboards beside its own; loneDay adds
 * one Iceland row on LONE_DAY, so a range without that day leaves an Iceland pick with no rows.
 */
export async function paymentsProject(options: { loneDay?: boolean } = {}): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-payments-"));
  roots.push(root);
  const source = path.join(EXAMPLES, "meridian-pay");
  await cp(source, root, {
    recursive: true,
    filter: (file) =>
      !file.startsWith(path.join(source, "dist")) &&
      !file.startsWith(path.join(source, ".hatchmark")),
  });
  await writeFile(path.join(root, "dashboards", "picks.yaml"), toYaml(PICKS_DASHBOARD));
  await writeFile(path.join(root, "dashboards", "ranges.yaml"), toYaml(RANGES_DASHBOARD));
  await writeFile(path.join(root, "dashboards", "regions.yaml"), toYaml(REGIONS_DASHBOARD));
  if (options.loneDay)
    await appendFile(
      path.join(root, "data", "payments.csv"),
      `${LONE_DAY},Europe,Iceland,Visa,Online,1000,900,9999999999,0\n`,
    );
  return root;
}

export async function removePaymentsProjects(): Promise<void> {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}
