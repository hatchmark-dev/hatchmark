import path from "node:path";
import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { beforeAll, describe, expect, it } from "vitest";
import { resolvePageState } from "../../src/compiler/page-state.js";
import { combinedState, customRangeDashboard } from "../../src/compiler/period-data.js";
import type { SegmentState } from "../../src/compiler/segment-build.js";
import type { ApiDashboard } from "../../src/serve/api-files.js";
import { apiDashboards, EXAMPLES, serveBuild } from "./built.js";
import { filteredExample } from "./page-state-fixture.js";

let pages: ApiDashboard[] = [];

beforeAll(async () => {
  const roots = [await filteredExample(), path.join(EXAMPLES, "meridian-pay")];
  for (const root of roots) pages.push(...(await apiDashboards(await serveBuild(root))).pages);
  pages = pages.filter((p) => p.segments !== undefined);
}, 240_000);

const page = (name: string) => pages.find((p) => p.data.name === name) as ApiDashboard;

/** The page URL parameters of a built combination, written from its own record. */
function stateParams(p: ApiDashboard, state: Pick<SegmentState, "selected" | "select">) {
  const params = new URLSearchParams();
  if (p.data.segmentFilter) params.set(p.data.segmentFilter.id, state.selected.join(","));
  for (const choices of p.segments?.selects ?? []) {
    const values = state.select?.[choices.id] ?? [];
    const keys = choices.options.filter((o) => values.includes(o.value)).map((o) => o.key);
    if (keys.length === 0) params.set(choices.id, "");
    for (const key of keys) params.append(choices.id, key);
  }
  return params;
}

function resolved(p: ApiDashboard, params: URLSearchParams): DashboardData {
  const state = resolvePageState(p, params);
  if ("problem" in state) throw new Error(`${params}: ${state.problem.message}`);
  return state.data;
}

describe("resolvePageState on built pages", () => {
  it("answers no parameters with the data the page shows first", () => {
    for (const p of pages)
      expect(resolvePageState(p, new URLSearchParams())).toEqual({ data: p.data });
  });

  it("answers every built combination and preset with the data the page embeds for it", () => {
    let checked = 0;
    for (const p of pages)
      for (const state of Object.values(p.segments?.states ?? {})) {
        const params = stateParams(p, state);
        expect(resolved(p, params), `${p.data.name} ${params}`).toEqual(state.data);
        for (const [key, preset] of Object.entries(state.periods?.presets ?? {})) {
          params.set(p.data.periodFilter?.id as string, key);
          expect(resolved(p, params), `${p.data.name} ${params}`).toEqual(preset);
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(40);
  });

  it("answers every built pick with the picked blocks over its combination's data", () => {
    let checked = 0;
    for (const p of pages)
      for (const [key, pick] of Object.entries(p.segments?.picks ?? {})) {
        const [header, id, value] = JSON.parse(key) as [string, string, string];
        const base = p.segments?.states[header] as SegmentState;
        const presets = { "": base.data, ...base.periods?.presets };
        for (const [preset, view] of Object.entries(presets)) {
          const params = stateParams(p, base);
          params.set(id, value);
          if (preset !== "") params.set(p.data.periodFilter?.id as string, preset);
          const own =
            pick.blocks[preset] ??
            (preset === "" ? pick.blocks[view.periodFilter?.selected ?? ""] : undefined) ??
            [];
          const state = resolvePageState(p, params);
          if ("problem" in state) throw new Error(state.problem.message);
          expect(state.picks, `${p.data.name} ${params}`).toEqual({ [id]: value });
          expect(state.cleared).toBeUndefined();
          for (const block of state.data.blocks)
            expect(block, `${p.data.name} ${params} ${block.id}`).toEqual(
              own.find((b) => b.id === block.id) ?? view.blocks.find((b) => b.id === block.id),
            );
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(100);
  });

  it("drops a pick these filters leave without rows and says so", () => {
    const p = page("global_payments");
    const [key] = Object.keys(p.segments?.picks ?? {});
    if (key === undefined) throw new Error("no picks");
    const [header, id, value] = JSON.parse(key) as [string, string, string];
    const { [key]: _, ...picks } = p.segments?.picks ?? {};
    const without = { ...p, segments: { ...p.segments, picks } } as ApiDashboard;
    const base = p.segments?.states[header] as SegmentState;
    const params = stateParams(p, base);
    params.set(id, value);
    expect(resolvePageState(without, params)).toEqual({ data: base.data, cleared: id });
  });

  it("computes custom ranges and sets of several values with the page's own functions", () => {
    const p = page("api");
    const all = p.segments?.states[JSON.stringify([[], ""])] as SegmentState;
    const custom = all.periods?.custom;
    if (custom === undefined) throw new Error("no custom range data");
    const params = new URLSearchParams({ period: "2026-03-01..2026-04-15" });
    expect(resolved(p, params)).toEqual(
      customRangeDashboard(custom, "period", { start: "2026-03-01", end: "2026-04-16" }),
    );
    const options = p.segments?.selects?.[0]?.options.slice(0, 2) ?? [];
    const set = new URLSearchParams(options.map((o) => ["channel", o.key]));
    set.append("segments", "big");
    const combined = combinedState(
      p.segments?.combine as never,
      JSON.stringify([[], "big"]),
      { channel: options.map((o) => o.key) },
      { channel: options.map((o) => o.value) },
    );
    expect(resolved(p, set)).toEqual(combined?.data);
    set.set("period", "last_30_days");
    expect(resolved(p, set)).toEqual(combined?.periods?.presets.last_30_days);
  });

  it("reads every value of a multiple select as All when no row lacks a value, as the page does", () => {
    const p = page("api");
    const choices = p.segments?.selects?.find((s) => s.id === "channel");
    if (choices === undefined || p.segments === undefined) throw new Error("no channel select");
    const every = new URLSearchParams(choices.options.map((o) => ["channel", o.key]));
    const all = new URLSearchParams([["channel", ""]]);
    expect(choices.blanks).toBe(true);
    expect(resolved(p, every)).not.toEqual(resolved(p, all));
    const { blanks: _, ...whole } = choices;
    const complete: ApiDashboard = {
      ...p,
      segments: {
        ...p.segments,
        selects: (p.segments.selects ?? []).map((s) => (s === choices ? whole : s)),
      },
    };
    expect(resolved(complete, every)).toEqual(resolved(complete, all));
  });

  it("switches every block that offers the grain, as the page's grain filter does", () => {
    const p = page("api");
    const data = resolved(p, new URLSearchParams({ grain: "week:sunday" }));
    expect(data.grainFilter?.selected).toBe("week:sunday");
    const line = data.blocks.find((b) => b.id === "revenue_by_region");
    if (line?.type !== "line" || line.grains === undefined) throw new Error("no grain switch");
    const option = line.grains.options.find((o) => o.key === "week:sunday");
    expect(line.grains.selected).toBe("week:sunday");
    expect(line.axis).toEqual(option?.axis);
    expect(line.series).toEqual(option?.series);
    const before = p.data.blocks.filter((b) => b.id !== "revenue_by_region");
    expect(data.blocks.filter((b) => b.id !== "revenue_by_region")).toEqual(before);
  });

  it("refuses filters and values the page doesn't offer, naming the ones it does", () => {
    const p = page("api");
    const problem = (query: string) => {
      const state = resolvePageState(p, new URLSearchParams(query));
      return "problem" in state ? state.problem : undefined;
    };
    expect(problem("region=West")).toMatchObject({
      code: "HM0002",
      expected: ["period", "grain", "segments", "channel"],
    });
    expect(problem("period=last_7_days")).toMatchObject({
      code: "HM0002",
      expected: ["last_30_days", "year_to_date", "last_complete_month"],
    });
    expect(problem("period=2020-01-01..2020-01-31")?.code).toBe("HM0002");
    expect(problem("period=last_30_days&period=year_to_date")?.code).toBe("HM0002");
    expect(problem("grain=day")).toMatchObject({ expected: ["week:sunday", "month"] });
    expect(problem("segments=big,small")).toMatchObject({ expected: ["big"] });
    expect(problem("segments=big,big")?.code).toBe("HM0002");
    expect(problem("channel=Carrier pigeon")?.code).toBe("HM0002");
    const meridian = page("global_payments");
    const columns = meridian.segments?.crossfilter ?? [];
    const two = new URLSearchParams(
      columns.slice(0, 2).map((c) => [c.id, c.options[0]?.key as string]),
    );
    const state = resolvePageState(meridian, two);
    expect("problem" in state && state.problem.code).toBe("HM0002");
  });
});
