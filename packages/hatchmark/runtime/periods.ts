import type { Geographies } from "@hatchmark/render/chart.js";
import type { BlockData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { useRanges } from "@hatchmark/render/format.js";
import { renderDashboardBlocks, type ZoomPayload, zoomCard } from "@hatchmark/render/page.js";
import { periodCaption, periodText } from "@hatchmark/render/period.js";
import type { RestrictedBlock } from "@hatchmark/render/restricted.js";
import { type LayoutTier, NAV_LAYOUTS } from "@hatchmark/render/spec/layout.js";
import { valueLang } from "@hatchmark/render/svg.js";
import { type PaletteName, type Theme, themeFor } from "@hatchmark/render/theme.js";
import { parseZoom } from "@hatchmark/render/zoom.js";
import type { PageData } from "../src/compiler/page-state.js";
import {
  type CombineData,
  combinedState,
  customRangeDashboard,
  type PeriodData,
} from "../src/compiler/period-data.js";
import { parseDaysKey } from "../src/compiler/periods.js";
import { joinPage, type PageShell } from "../src/compiler/split.js";
import { useCountyRegions } from "../src/geo/aliases.js";
import { pageCountyRegions } from "./us-counties.js";

useCountyRegions(pageCountyRegions);

let theme: Theme | undefined;

let restricted: { stubs: Map<string, RestrictedBlock>; order: readonly string[] } | undefined;

function placed(data: DashboardData): DashboardData {
  if (restricted === undefined) return data;
  const { stubs, order } = restricted;
  const own = new Map(data.blocks.map((b) => [b.id, b]));
  const blocks = order.flatMap((id) => {
    const block = own.get(id) ?? stubs.get(id);
    return block === undefined ? [] : [block as BlockData];
  });
  const rest = data.blocks.filter((b) => !order.includes(b.id));
  return { ...data, blocks: [...blocks, ...rest] };
}

export interface PeriodView {
  key: string;
  blocks: string;
  caption: string;
  name: string;
  dates?: string;
  nameIsDates: boolean;
  lang?: string;
  presetOnly: string[];
  picks: NonNullable<DashboardData["blocks"][number]["pick"]>[];
}

function view(
  payload: PeriodData,
  requested: string,
  ranges: Record<string, string> = {},
): PeriodView | undefined {
  useRanges(ranges);
  const days = parseDaysKey(requested);
  const key = requested;
  let data: DashboardData | undefined = payload.presets[key];
  let presetOnly: string[] = [];
  if (data === undefined && days && payload.custom) {
    data = customRangeDashboard(payload.custom, payload.filter, days);
    const metrics = data.metrics;
    presetOnly = payload.custom.presetOnly.flatMap((m) => (metrics[m] ? [metrics[m].label] : []));
  }
  if (data?.periodFilter === undefined) return undefined;
  const text = periodText(data.periodFilter, data.locale);
  data = placed(data);
  const lang = valueLang(data.locale);
  return {
    key,
    blocks: renderDashboardBlocks(
      data,
      theme,
      (globalThis as { hatchmarkGeo?: Geographies }).hatchmarkGeo,
      layouts(),
    ),
    caption: periodCaption(data),
    name: text.name,
    ...(text.dates ? { dates: text.dates } : {}),
    nameIsDates: text.nameIsDates,
    ...(lang === undefined ? {} : { lang }),
    presetOnly,
    picks: data.blocks.flatMap((block) => (block.pick ? [block.pick] : [])),
  };
}

const layouts = (): readonly LayoutTier[] | undefined =>
  typeof document !== "undefined" && document.querySelector("[data-hm-nav]")
    ? NAV_LAYOUTS
    : undefined;

function render(
  whole: DashboardData,
  ranges: Record<string, string> = {},
): { blocks: string; caption: string } {
  useRanges(ranges);
  const data = placed(whole);
  return {
    blocks: renderDashboardBlocks(
      data,
      theme,
      (globalThis as { hatchmarkGeo?: Geographies }).hatchmarkGeo,
      layouts(),
    ),
    caption: periodCaption(data),
  };
}

(globalThis as { hatchmarkPeriods?: unknown }).hatchmarkPeriods = {
  view,
  render,
  combine: (
    combine: CombineData,
    base: string,
    chosen: Record<string, string[]>,
    values: Record<string, (string | number | boolean)[]>,
  ) => combinedState(combine, base, chosen, values),
  zoom: (payload: ZoomPayload, range: string | undefined) =>
    zoomCard(payload, range === undefined ? undefined : parseZoom(range), layouts()),
  join: (shell: PageShell, parts: PageData[]) => joinPage(shell, parts),
  look: (palette: PaletteName) => {
    theme = themeFor(palette);
  },
  restrict: (stubs: RestrictedBlock[], order: readonly string[]) => {
    restricted = { stubs: new Map(stubs.map((s) => [s.id, s])), order };
  },
};
