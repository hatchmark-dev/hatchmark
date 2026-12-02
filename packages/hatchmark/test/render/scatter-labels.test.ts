import type { ScatterData, ScatterPoint } from "@hatchmark/render/compiler/dashboard-data.js";
import { chartRuntimeData, chartTable } from "@hatchmark/render/describe.js";
import { cssPaint, DEFAULT_THEME, type RenderContext } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const variant = GALLERY.find((v) => v.variant === "scatter-color-other");
if (variant === undefined) throw new Error("scatter-color-other gallery variant missing");
const base = variant.data.blocks.find((b) => b.type === "scatter") as ScatterData;
const ctx: RenderContext = { data: variant.data, theme: DEFAULT_THEME, paint: cssPaint };

function withColors(
  colors: NonNullable<ScatterData["colors"]>,
  points: Pick<ScatterPoint, "color" | "group">[],
): ScatterData {
  return {
    ...base,
    colors,
    points: points.map((p, i) => ({ ...(base.points[i] as ScatterPoint), ...p })),
  };
}

function shown(block: ScatterData): { tooltip: Record<string, string>; table: string[] } {
  const data = chartRuntimeData(block, ctx);
  const tooltip = Object.fromEntries(data.headers.map((h, i) => [h, data.status?.[i] ?? ""]));
  const table = [...chartTable(block, ctx, "").matchAll(/<\/th><td>([^<]*)<\/td>/g)].map(
    (m) => m[1] ?? "",
  );
  return { tooltip, table };
}

const label = (block: ScatterData, i: number) => (block.points[i] as ScatterPoint).label;

describe("scatter colour labels in the tooltip and the data table", () => {
  it("names each point's colour as the key does, so the text (empty) and an empty value differ", () => {
    const block = withColors(
      [
        { key: "(empty)", label: '"(empty)"', slot: 1, points: 1 },
        { key: null, label: "(empty)", slot: 2, points: 1 },
        { key: "West", label: "West", slot: 3, points: 1 },
      ],
      [
        { color: "(empty)", group: 0 },
        { color: null, group: 1 },
        { color: "West", group: 2 },
      ],
    );
    const { tooltip, table } = shown(block);
    expect(tooltip[label(block, 0)]).toBe('"(empty)"');
    expect(tooltip[label(block, 1)]).toBe("(empty)");
    expect(tooltip[label(block, 2)]).toBe("West");
    expect(table.slice(0, 3)).toEqual(["&quot;(empty)&quot;", "(empty)", "West"]);
  });

  it("keeps a folded value apart from a named colour that already shows the same text", () => {
    const block = withColors(
      [
        { key: '"(empty)"', label: '"(empty)"', slot: 1, points: 1 },
        { label: "Other (2 more)", slot: 0, points: 2 },
      ],
      [
        { color: '"(empty)"', group: 0 },
        { color: "(empty)", group: 1 },
        { color: "North", group: 1 },
      ],
    );
    const { tooltip, table } = shown(block);
    expect(tooltip[label(block, 0)]).toBe('"(empty)"');
    expect(tooltip[label(block, 1)]).toBe('"(empty)" #2');
    expect(tooltip[label(block, 2)]).toBe("North");
    expect(table.slice(0, 3)).toEqual(["&quot;(empty)&quot;", "&quot;(empty)&quot; #2", "North"]);
  });

  it("never gives a folded value a suffixed text that another value holds as written", () => {
    const block = withColors(
      [
        { key: '"(empty)"', label: '"(empty)"', slot: 1, points: 1 },
        { label: "Other (3 more)", slot: 0, points: 3 },
      ],
      [
        { color: '"(empty)"', group: 0 },
        { color: "(empty)", group: 1 },
        { color: '"(empty)" #2', group: 1 },
        { color: "Other", group: 1 },
      ],
    );
    const { tooltip, table } = shown(block);
    expect(tooltip[label(block, 0)]).toBe('"(empty)"');
    expect(tooltip[label(block, 1)]).toBe('"(empty)" #3');
    expect(tooltip[label(block, 2)]).toBe('"(empty)" #2');
    expect(tooltip[label(block, 3)]).toBe("Other");
    expect(new Set(table.slice(0, 4)).size).toBe(4);
  });

  it("quotes the text (empty) inside Other, where the point keeps its own value", () => {
    const block = withColors(
      [
        { key: null, label: "(empty)", slot: 1, points: 1 },
        { label: "Other (2 more)", slot: 0, points: 2 },
      ],
      [
        { color: null, group: 0 },
        { color: "(empty)", group: 1 },
        { color: "North", group: 1 },
      ],
    );
    const { tooltip, table } = shown(block);
    expect(tooltip[label(block, 0)]).toBe("(empty)");
    expect(tooltip[label(block, 1)]).toBe('"(empty)"');
    expect(tooltip[label(block, 2)]).toBe("North");
    expect(table.slice(0, 3)).toEqual(["(empty)", "&quot;(empty)&quot;", "North"]);
  });
});
