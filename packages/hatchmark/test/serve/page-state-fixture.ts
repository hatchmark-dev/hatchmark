import { writeFile } from "node:fs/promises";
import path from "node:path";
import { writeExample } from "../node/fixture.js";
import { toYaml } from "../yaml.js";

/** A dashboard with every kind of filter a page can carry, on the global sales example. */
export async function filteredExample(): Promise<string> {
  const root = await writeExample(
    {},
    {
      api: {
        title: "Filtered sales",
        period: { asOf: "latest_data", range: "year_to_date", compare: "previous_period" },
        filters: [
          {
            type: "period",
            id: "period",
            options: [{ last: 30, unit: "day" }, "year_to_date", { last_complete: "month" }],
            default: "year_to_date",
          },
          { type: "grain", id: "grain", options: ["week", "month"], default: "month" },
          { type: "select", id: "channel", column: "channel", multiple: true },
          { type: "segment", id: "segments", segments: ["big"] },
        ],
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          {
            type: "line",
            id: "revenue_by_region",
            metrics: ["revenue"],
            grain: "month",
            grains: ["week", "month"],
            split: "region",
          },
          { type: "bar", id: "revenue_by_country", metrics: ["revenue"], by: "country", limit: 6 },
          { type: "table", id: "by_category", by: ["category"], metrics: ["revenue", "orders"] },
        ],
      },
    },
  );
  await writeFile(
    path.join(root, "segments", "big.yaml"),
    toYaml({ label: "Big orders", filters: [{ column: "amount", op: "gte", value: 150 }] }),
  ).catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(root, "segments"));
    await writeFile(
      path.join(root, "segments", "big.yaml"),
      toYaml({ label: "Big orders", filters: [{ column: "amount", op: "gte", value: 150 }] }),
    );
  });
  return root;
}
