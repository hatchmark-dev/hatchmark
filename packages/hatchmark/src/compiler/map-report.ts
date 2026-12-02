import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { classOf } from "@hatchmark/render/compiler/map-scale.js";
import { formatSpan } from "@hatchmark/render/format.js";
import { selectText } from "@hatchmark/render/select.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { matchRegion, regionName } from "../geo/aliases.js";
import { leafBlocks, type Project } from "../spec/index.js";
import { blockId } from "../spec/units.js";

/** One distinct value of a map's region column and what became of its rows. */
export interface MatchReportEntry {
  key: string | number | boolean | null;
  rows: number;
  value: number | null;
  /**
   * matched: on the map, in the bar list and the totals. outside: a region outside the map's
   * focus. not_drawn: a real region the map does not draw. ambiguous: could name several regions.
   * unmatched: names no region.
   */
  status: "matched" | "outside" | "not_drawn" | "ambiguous" | "unmatched";
  region?: string;
  name?: string;
  /** How a matched value was recognised: a code system or a name. */
  by?: string;
  candidates?: { id: string; name: string }[];
  suggestions?: { id: string; name: string }[];
}

/** Which rows of a map block joined which region, and which did not and why. */
export interface MapMatchReport {
  dashboard: string;
  block: string;
  /** With values: the metric this report counts, one report per metric. */
  metric?: string;
  geo: MapData["geo"];
  column: string;
  rows: {
    total: number;
    matched: number;
    /** With focus: rows naming a region outside it. */
    outside?: number;
    notDrawn: number;
    ambiguous: number;
    unmatched: number;
  };
  /** Drawn regions with rows. */
  regions: number;
  entries: MatchReportEntry[];
}

const named = (geo: MapData["geo"], id: string) => ({ id, name: regionName(geo, id) ?? id });

/** The match report of a map block, from its assembled match list. */
export function matchReport(dashboard: string, data: MapData): MapMatchReport {
  const entries = data.match.map((m): MatchReportEntry => {
    const base = { key: m.key, rows: m.rows, value: m.value };
    const found = matchRegion(data.geo, m.key);
    if (m.region !== null) {
      return {
        ...base,
        status: "matched",
        ...named(data.geo, m.region),
        region: m.region,
        ...(found.kind === "matched" ? { by: found.by } : {}),
      };
    }
    if (
      data.focus !== undefined &&
      (found.kind === "matched" || found.kind === "not_drawn") &&
      !data.focus.ids.includes(found.id)
    ) {
      return { ...base, status: "outside", ...named(data.geo, found.id), region: found.id };
    }
    if (found.kind === "not_drawn") {
      return { ...base, status: "not_drawn", region: found.id, name: found.name };
    }
    if (found.kind === "ambiguous") {
      return {
        ...base,
        status: "ambiguous",
        candidates: found.candidates.map((id) => named(data.geo, id)),
      };
    }
    return {
      ...base,
      status: "unmatched",
      suggestions:
        found.kind === "unmatched" ? found.suggestions.map((id) => named(data.geo, id)) : [],
    };
  });
  const sum = (status: MatchReportEntry["status"]) =>
    entries.filter((e) => e.status === status).reduce((n, e) => n + e.rows, 0);
  const matched = sum("matched");
  const outside = sum("outside");
  const notDrawn = sum("not_drawn");
  const ambiguous = sum("ambiguous");
  const unmatched = sum("unmatched");
  return {
    dashboard,
    block: data.id,
    geo: data.geo,
    column: data.column,
    rows: {
      total: matched + outside + notDrawn + ambiguous + unmatched,
      matched,
      ...(data.focus === undefined ? {} : { outside }),
      notDrawn,
      ambiguous,
      unmatched,
    },
    regions: data.regions.length,
    entries,
  };
}

/**
 * Every map block's match report in a dashboard. A map with values reports each metric on its own,
 * with exactly the rows that metric reads, as its one-metric map would.
 */
export function matchReports(data: DashboardData): MapMatchReport[] {
  return data.blocks.flatMap((b) => {
    if (b.type !== "map") return [];
    if (b.values === undefined) return [matchReport(data.name, b)];
    return b.values.map((v) => {
      const { dashboard, block, ...rest } = matchReport(data.name, {
        ...b,
        regions: v.regions,
        match: v.match,
      });
      return { dashboard, block, metric: v.metric, ...rest };
    });
  });
}

const quoted = (key: MatchReportEntry["key"]) =>
  key === null ? "(empty)" : JSON.stringify(String(key));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * HM5041 for values that match no region, HM5042 for ambiguous ones and HM5043 for regions the map
 * does not draw: rows are never left out of a map without a warning that names them.
 */
export function matchDiagnostics(project: Project, data: DashboardData): Diagnostic[] {
  const file = project.dashboards.get(data.name);
  const spec = file?.spec;
  if (file === undefined || spec === undefined) return [];
  const out: Diagnostic[] = [];
  for (const report of matchReports(data)) {
    const placed = leafBlocks(spec.blocks).find((p) => blockId(p.block, p.index) === report.block);
    if (placed === undefined) continue;
    const pointer = `${placed.pointer}/region`;
    const at = { file: file.file, pointer, ...file.document.locationOf(pointer) };
    const map = `map "${report.block}"${report.metric === undefined ? "" : ` (${report.metric})`}`;
    const listed = (status: MatchReportEntry["status"]) =>
      report.entries.filter((e) => e.status === status).sort((a, b) => b.rows - a.rows);
    const unmatched = listed("unmatched");
    if (unmatched.length > 0) {
      const shown = unmatched.slice(0, 5).map((e) => {
        const hint = e.suggestions?.[0];
        return `${quoted(e.key)} (${plural(e.rows, "row")}${hint ? `; did you mean ${hint.name}?` : ""})`;
      });
      out.push({
        code: "HM5041",
        severity: "warning",
        message: `${map} leaves out ${plural(report.rows.unmatched, "row")}: ${plural(unmatched.length, "value")} of "${report.column}" match no region of ${report.geo}: ${shown.join(", ")}${unmatched.length > 5 ? `, and ${unmatched.length - 5} more` : ""}`,
        ...at,
        help: "fix the values in the data, or filter those rows out; build --json and check --json list every value in the match report",
        docs: docsCommand("HM5041"),
      });
    }
    const ambiguous = listed("ambiguous");
    if (ambiguous.length > 0) {
      const shown = ambiguous
        .slice(0, 5)
        .map(
          (e) =>
            `${quoted(e.key)} could be ${(e.candidates ?? []).map((c) => `${c.name} (${c.id})`).join(" or ")}`,
        );
      out.push({
        code: "HM5042",
        severity: "warning",
        message: `${map} leaves out ${plural(report.rows.ambiguous, "row")} with ambiguous regions: ${shown.join("; ")}`,
        ...at,
        help: "use a code or the full name in the data",
        docs: docsCommand("HM5042"),
      });
    }
    const regions = new Map<string, { name: string; rows: number }>();
    for (const e of listed("not_drawn")) {
      const id = e.region ?? String(e.key);
      const seen = regions.get(id);
      regions.set(id, { name: e.name ?? id, rows: (seen?.rows ?? 0) + e.rows });
    }
    const hidden = [...regions.values()].sort((a, b) => b.rows - a.rows);
    if (hidden.length > 0) {
      const shown = hidden.slice(0, 5).map((e) => `${e.name} (${plural(e.rows, "row")})`);
      out.push({
        code: "HM5043",
        severity: "warning",
        message: `${map} does not draw ${hidden.length === 1 ? "a region" : `${hidden.length} regions`} with rows: ${shown.join(", ")}${hidden.length > 5 ? `, and ${hidden.length - 5} more` : ""}; they are left out of the map, the bar list and the totals`,
        ...at,
        help: "show them in a table beside the map, or filter them out on purpose",
        docs: docsCommand("HM5043"),
      });
    }
  }
  return out;
}

/**
 * HM5045 for each symbol map metric that is negative in some region in any of the views a page
 * carries (the landing view first, then every period preset and every select or segment state):
 * those regions get no circle in that view. One warning per metric names the regions, lowest value
 * first, and says when some are negative only outside the landing view.
 */
export function symbolSizeDiagnostics(
  project: Project,
  name: string,
  views: readonly DashboardData[],
): Diagnostic[] {
  const file = project.dashboards.get(name);
  const spec = file?.spec;
  if (file === undefined || spec === undefined) return [];
  const lowest = new Map<
    string,
    { geo: MapData["geo"]; metric: string; regions: Map<string, number>; elsewhere: boolean }
  >();
  for (const [at, data] of views.entries())
    for (const block of data.blocks) {
      if (block.type !== "map" || block.shape !== "symbols") continue;
      (block.values ?? [block]).forEach((reading, i) => {
        const key = JSON.stringify([block.id, block.values === undefined ? null : i]);
        const found = lowest.get(key) ?? {
          geo: block.geo,
          metric: reading.metric,
          regions: new Map(),
          elsewhere: false,
        };
        for (const g of reading.regions)
          if (g.value !== null && g.value < 0) {
            if (at > 0 && !found.regions.has(g.id)) found.elsewhere = true;
            found.regions.set(g.id, Math.min(g.value, found.regions.get(g.id) ?? 0));
          }
        lowest.set(key, found);
      });
    }
  return [...lowest].flatMap(([key, { geo, metric, regions, elsewhere }]) => {
    if (regions.size === 0) return [];
    const [id, index] = JSON.parse(key) as [string, number | null];
    const placed = leafBlocks(spec.blocks).find((p) => blockId(p.block, p.index) === id);
    if (placed === undefined) return [];
    const pointer = `${placed.pointer}/${index === null ? "value" : `values/${index}`}`;
    const negative = [...regions].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
    const shown = negative.slice(0, 5).map(([g]) => regionName(geo, g) ?? g);
    return [
      {
        code: "HM5045",
        severity: "warning",
        message: `map "${id}" sizes symbols by "${metric}", which is negative in ${plural(negative.length, "region")}${elsewhere ? " in at least one period or filter choice" : ""}: ${shown.join(", ")}${negative.length > 5 ? `, and ${negative.length - 5} more` : ""}; they get no circle there`,
        file: file.file,
        pointer,
        ...file.document.locationOf(pointer),
        help: "size by a metric that is zero or more, or remove shape: symbols to colour the regions by the signed value",
        docs: docsCommand("HM5045"),
      } satisfies Diagnostic,
    ];
  });
}

/**
 * HM5046 for each map reading on a threshold scale whose breaks miss its values: in some view the
 * page carries (the landing view first, then every period preset and every select or segment
 * state), every region with a value falls below the lowest break or at or above the highest, so
 * the map shows one colour. A view with fewer than two regions with a value never counts, and
 * neither does one whose values all sit between two breaks, which the breaks were written to mark.
 */
export function thresholdScaleDiagnostics(
  project: Project,
  name: string,
  views: readonly DashboardData[],
): Diagnostic[] {
  const file = project.dashboards.get(name);
  const spec = file?.spec;
  if (file === undefined || spec === undefined) return [];
  const missed = new Map<
    string,
    {
      metric: string;
      breaks: readonly number[];
      landing: boolean;
      views: number;
      sides: Set<"below" | "above">;
      lo: number;
      hi: number;
      example?: DashboardData;
    }
  >();
  for (const [at, data] of [...new Set(views)].entries())
    for (const block of data.blocks) {
      if (block.type !== "map" || block.shape === "symbols") continue;
      (block.values ?? [block]).forEach((reading, i) => {
        const { breaks, type } = reading.scale;
        if (type !== "threshold" || breaks.length === 0) return;
        const values = reading.regions.flatMap((g) => (g.value === null ? [] : [g.value]));
        if (values.length < 2) return;
        const classes = new Set(values.map((v) => classOf(v, breaks)));
        const [only] = classes;
        if (classes.size !== 1 || (only !== 0 && only !== breaks.length)) return;
        const key = JSON.stringify([block.id, block.values === undefined ? null : i]);
        const found = missed.get(key) ?? {
          metric: reading.metric,
          breaks,
          landing: false,
          views: 0,
          sides: new Set(),
          lo: Number.POSITIVE_INFINITY,
          hi: Number.NEGATIVE_INFINITY,
        };
        found.landing ||= at === 0;
        if (at > 0) found.example ??= data;
        found.views += 1;
        found.sides.add(only === 0 ? "below" : "above");
        found.lo = Math.min(found.lo, ...values);
        found.hi = Math.max(found.hi, ...values);
        missed.set(key, found);
      });
    }
  const [landingView] = [...new Set(views)];
  const choice = (d: DashboardData) => {
    const segments = d.segmentFilter;
    const period = d.periodFilter;
    const preset = period?.options.find((o) => o.key === period.selected);
    const landingSelect = (id: string) =>
      landingView?.selectFilters?.find((f) => f.id === id)?.selected ?? [];
    return [
      ...(d.selectFilters ?? []).flatMap((f) =>
        f.selected.length === 0 && landingSelect(f.id).length === 0
          ? []
          : [`${f.label}: ${selectText(f.selected)}`],
      ),
      ...(segments === undefined ||
      (segments.selected.length === 0 && (landingView?.segmentFilter?.selected ?? []).length === 0)
        ? []
        : [
            `${segments.label}: ${
              segments.selected.length === 0
                ? "none"
                : segments.selected
                    .map((n) => segments.options.find((o) => o.name === n)?.label ?? n)
                    .join(", ")
            }`,
          ]),
      ...(period === undefined
        ? []
        : [
            preset?.label ??
              (preset?.current ? formatSpan(preset.current, d.locale) : period.selected),
          ]),
    ].join("; ");
  };
  const shown = (v: number, digits: number) => {
    const rounded = Number(v.toPrecision(digits));
    return Number.isFinite(rounded) ? rounded : v;
  };
  return [...missed].flatMap(
    ([key, { metric, breaks, landing, views: count, sides, lo, hi, example }]) => {
      const [id] = JSON.parse(key) as [string, number | null];
      const placed = leafBlocks(spec.blocks).find((p) => blockId(p.block, p.index) === id);
      if (placed === undefined) return [];
      const pointer = `${placed.pointer}/scale`;
      const lowest = breaks[0] as number;
      const highest = breaks.at(-1) as number;
      const kept = (digits: number) => {
        const from = shown(lo, digits);
        const to = shown(hi, digits);
        return (
          (sides.has("below") ? from < lowest : from >= highest) &&
          (sides.has("above") ? to >= highest : to < lowest) &&
          (lo === hi || from < to)
        );
      };
      const digits = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].find(kept) ?? 17;
      const range = `values from ${shown(lo, digits)} to ${shown(hi, digits)}`;
      const named = example === undefined ? "" : choice(example);
      const instance = named === "" ? "" : ` (for example ${named})`;
      const where = landing
        ? count > 1
          ? `in the landing view and ${plural(count - 1, "more period or filter choice", "more period or filter choices")}${instance}`
          : "in the landing view"
        : `in ${plural(count, "period or filter choice", "period or filter choices")}${instance}`;
      const side =
        sides.size === 2
          ? `falls below ${lowest} or at or above ${highest}, outside every break`
          : sides.has("below")
            ? `falls below the lowest break, ${lowest}`
            : `is at or above the highest break, ${highest}`;
      return [
        {
          code: "HM5046",
          severity: "warning",
          message: `map "${id}" colours "${metric}" on fixed breaks that miss its values ${where}: every region with a value ${side} (${range}), so the map shows one colour there`,
          file: file.file,
          pointer,
          ...file.document.locationOf(pointer),
          help: "use a quantile or linear scale, which follows each period and filter, or set breaks that cover the filtered values",
          docs: docsCommand("HM5046"),
        } satisfies Diagnostic,
      ];
    },
  );
}
