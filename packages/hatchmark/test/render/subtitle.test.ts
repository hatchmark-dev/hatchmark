import type {
  BarData,
  DashboardData,
  LineData,
  TableData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { cardHeading } from "@hatchmark/render/draw.js";
import { blockHeading, renderDashboardPage, renderedHeading } from "@hatchmark/render/index.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { GALLERY, SALES } from "../../gallery/variants.js";
import { dashboardSchema } from "../../src/spec/dashboard.js";
import { jsonSchema } from "../../src/spec/index.js";

const ASSETS = { runtime: "../_hatchmark/hatchmark.js", fonts: {} };

const BASE_DASHBOARD = {
  title: "Subtitle test",
  period: { asOf: "2026-11-30", range: "last_90_days", compare: "previous_period" },
};

const SUBTITLED_BLOCKS = [
  { type: "line", metrics: ["revenue"], grain: "month" },
  { type: "area", metrics: ["revenue"], grain: "month" },
  { type: "bar", metrics: ["revenue"], by: "region" },
  { type: "pie", metric: "revenue", by: "region" },
  { type: "donut", metric: "revenue", by: "region" },
  { type: "bar_list", metric: "revenue", by: "region" },
  { type: "table", by: ["region"], metrics: ["revenue"] },
  { type: "scatter", x: "orders", y: "revenue", by: "region" },
  { type: "map", geo: "us-states", region: "state", value: "revenue" },
  { type: "cohort", metric: "revenue", grain: "month" },
  { type: "waterfall", metric: "revenue", steps: ["orders"] },
  { type: "funnel", steps: ["orders", "revenue"] },
  { type: "heatmap", x: "region", y: "channel", value: "revenue" },
] as const;

describe("block subtitle schema", () => {
  it("accepts omitted, false, and trimmed non-empty strings on every subtitle-bearing block", () => {
    for (const block of SUBTITLED_BLOCKS) {
      const omitted = dashboardSchema.safeParse({ ...BASE_DASHBOARD, blocks: [block] });
      expect(omitted.success, block.type).toBe(true);

      const hidden = dashboardSchema.safeParse({
        ...BASE_DASHBOARD,
        blocks: [{ ...block, subtitle: false }],
      });
      expect(hidden.success, `${block.type} false`).toBe(true);
      if (hidden.success) {
        const parsed = hidden.data.blocks[0] as { subtitle?: false | string };
        expect(parsed.subtitle).toBe(false);
      }

      const custom = dashboardSchema.safeParse({
        ...BASE_DASHBOARD,
        blocks: [{ ...block, subtitle: "  Custom subtitle  " }],
      });
      expect(custom.success, `${block.type} custom`).toBe(true);
      if (custom.success) {
        const parsed = custom.data.blocks[0] as { subtitle?: false | string };
        expect(parsed.subtitle).toBe("Custom subtitle");
      }
    }
  });

  it("rejects empty, whitespace-only, and true subtitles in both Zod and JSON Schema", () => {
    const validate = new Ajv2020({ strict: false, logger: false }).compile(jsonSchema("dashboard"));
    for (const subtitle of ["", "   ", true]) {
      const doc = {
        ...BASE_DASHBOARD,
        blocks: [{ type: "line", metrics: ["revenue"], grain: "month", subtitle }],
      };
      expect(dashboardSchema.safeParse(doc).success, `zod ${JSON.stringify(subtitle)}`).toBe(false);
      expect(validate(doc), `json-schema ${JSON.stringify(subtitle)}`).toBe(false);
    }
    expect(
      validate({
        ...BASE_DASHBOARD,
        blocks: [{ type: "line", metrics: ["revenue"], grain: "month", subtitle: "Custom" }],
      }),
    ).toBe(true);
  });

  it("rejects subtitle on kpi, text, and group blocks", () => {
    const unsupported = [
      { type: "kpi", metric: "revenue", subtitle: false },
      { type: "text", markdown: "Note", subtitle: "Custom" },
      {
        type: "group",
        title: "Group",
        subtitle: false,
        blocks: [{ type: "kpi", metric: "revenue" }],
      },
    ];
    for (const block of unsupported) {
      const result = dashboardSchema.safeParse({ ...BASE_DASHBOARD, blocks: [block] });
      expect(result.success, block.type).toBe(false);
    }
  });
});

describe("block subtitle rendering", () => {
  const ctx = { data: SALES } as Parameters<typeof blockHeading>[1];
  const line = SALES.blocks.find((b): b is LineData => b.type === "line");
  const bar = SALES.blocks.find((b): b is BarData => b.type === "bar");
  const table = SALES.blocks.find((b): b is TableData => b.type === "table");
  if (!line || !bar || !table) throw new Error("missing sample blocks");

  it("keeps the auto-generated subtitle when omitted, suppresses it on false, and overrides on string", () => {
    const auto = blockHeading(line, ctx).subtitle;
    expect(auto.length).toBeGreaterThan(0);

    expect(blockHeading({ ...line, subtitle: false }, ctx).subtitle).toBe("");
    expect(blockHeading({ ...line, subtitle: "  Custom <subtitle> & more  " }, ctx).subtitle).toBe(
      "Custom <subtitle> & more",
    );
  });

  it("omits the subtitle <p> on subtitle: false and escapes custom subtitles in HTML", () => {
    const data: DashboardData = {
      ...SALES,
      blocks: [
        line,
        { ...bar, id: "bar_hidden", title: "Hidden subtitle card", subtitle: false },
        {
          ...table,
          id: "table_hidden",
          title: "Table without subtitle",
          subtitle: false,
        },
        {
          ...bar,
          id: "bar_custom",
          title: "Custom subtitle card",
          subtitle: "Q4 <actuals> & targets",
        },
      ],
    };
    const html = renderDashboardPage(data, { assets: ASSETS });

    const headOf = (id: string) => {
      const start = html.indexOf(`aria-labelledby="hm-${id}-t"`);
      expect(start, id).toBeGreaterThan(-1);
      const headStart = html.indexOf('<header class="hm-card-head', start);
      const headEnd = html.indexOf("</header>", headStart);
      return html.slice(headStart, headEnd + "</header>".length);
    };

    expect(headOf(line.id)).toContain("<p>");
    expect(headOf("bar_hidden")).not.toContain("<p>");
    expect(headOf("table_hidden")).not.toContain("<p");
    expect(html).not.toContain('aria-describedby="hm-table_hidden-s"');
    expect(headOf("bar_custom")).toContain("<p>Q4 &lt;actuals&gt; &amp; targets</p>");
  });

  it("applies subtitle override across every subtitle-bearing block type", () => {
    const types = [
      "line",
      "area",
      "bar",
      "pie",
      "donut",
      "bar_list",
      "table",
      "scatter",
      "map",
      "cohort",
      "waterfall",
      "funnel",
      "heatmap",
    ] as const;

    for (const type of types) {
      const found = GALLERY.flatMap((entry) =>
        entry.data.blocks
          .filter((b) => b.type === type)
          .map((block) => ({ block, data: entry.data })),
      )[0];
      expect(found, type).toBeDefined();
      if (!found) continue;
      const entryCtx = { data: found.data } as Parameters<typeof renderedHeading>[1];
      const titled = { ...found.block, title: "Card title" };
      expect(renderedHeading(titled, entryCtx).subtitle.length, type).toBeGreaterThan(0);
      expect(renderedHeading({ ...titled, subtitle: false }, entryCtx).subtitle, type).toBe("");
      expect(renderedHeading({ ...titled, subtitle: "Custom" }, entryCtx).subtitle, type).toBe(
        "Custom",
      );
      expect(cardHeading({ ...titled, subtitle: "Custom" }, entryCtx).subtitle, type).toBe(
        "Custom",
      );
      expect(cardHeading({ ...titled, subtitle: false }, entryCtx).subtitle, type).toBe("");
    }
  });
});

describe("print header separator CSS", () => {
  it("skips .hm-sr and [hidden] children in .hm-header-side when printing", () => {
    const html = renderDashboardPage(SALES, { assets: ASSETS });
    expect(html).not.toContain(".hm-header-side>:not(:last-child)::after");
    expect(html).toContain(
      ".hm-header-side>:not(.hm-sr,[hidden]):has(~:not(.hm-sr,[hidden]))::after",
    );
  });
});
