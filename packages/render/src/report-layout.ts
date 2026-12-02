import type { BlockData, DashboardData } from "./compiler/dashboard-data.js";
import { layoutItems, nestBlocks } from "./spec/layout.js";

export type PageSelect = NonNullable<DashboardData["selectFilters"]>[number];

/** A report's band of in-page select filters, with the ids of the blocks it spans. */
export interface ReportBand {
  filters: string[];
  blocks: string[];
}

export function inPage(data: DashboardData, filter: PageSelect): boolean {
  return data.report !== undefined && (filter.blocks?.length ?? 0) > 0;
}

export function pageSections(data: DashboardData): BlockData[][] {
  if (data.report === undefined) return [data.blocks];
  const breaks = new Set(data.report.breaks);
  const sections: BlockData[][] = [];
  for (const block of data.blocks) {
    const last = sections.at(-1);
    if (last === undefined || breaks.has(block.id)) sections.push([block]);
    else last.push(block);
  }
  return sections;
}

/** The bands of a report's in-page select filters: each spans the items its filters reach. */
export function reportBands(
  data: DashboardData,
  items: readonly { blocks: readonly string[] }[],
): { first: number; last: number; filters: PageSelect[] }[] {
  const reach = (filter: PageSelect) => {
    const at = items.flatMap((item, i) =>
      item.blocks.some((id) => filter.blocks?.includes(id)) ? [i] : [],
    );
    return { filter, first: at[0] ?? -1, last: at.at(-1) ?? -1 };
  };
  const bands: { first: number; last: number; filters: PageSelect[] }[] = [];
  for (const { filter, first, last } of (data.selectFilters ?? [])
    .filter((f) => inPage(data, f))
    .map(reach)
    .filter((r) => r.first >= 0)
    .sort((a, b) => a.first - b.first)) {
    const open = bands.at(-1);
    if (open !== undefined && first <= open.last) {
      open.last = Math.max(open.last, last);
      open.filters.push(filter);
    } else bands.push({ first, last, filters: [filter] });
  }
  return bands;
}

/** A whole report's bands, for a page that draws only some of its blocks (DashboardData.report.bands). */
export function reportBandPlan(data: DashboardData): ReportBand[] {
  const items = pageSections(data).flatMap((blocks) =>
    layoutItems(nestBlocks(blocks, data.layoutGroups)).map((item) => ({
      blocks: item.blocks.map((i) => (blocks[i] as BlockData).id),
    })),
  );
  return reportBands(data, items).map((band) => ({
    filters: band.filters.map((f) => f.id),
    blocks: items.slice(band.first, band.last + 1).flatMap((item) => item.blocks),
  }));
}
