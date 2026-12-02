import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  BLOCK_TIERS,
  type BlockPayload,
  blockPayload,
  blockStyles,
  cssPaint,
  formatRange,
  gridItems,
  MIN_BLOCK_WIDTH,
  PHONE_VIEWPORT,
  payloadDashboard,
  recordRanges,
  renderBlock,
  themeFor,
} from "@hatchmark/render/index.js";
import type { LayoutTier } from "@hatchmark/render/spec/layout.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { usedGeographies } from "../../src/geo/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const LOOK = { palette: "bluebell" } as const;
const WIDTHS = [190, 333, 599, 600, 1111, 1600];

const dashboards: DashboardData[] = [
  ...GALLERY.filter((e) => e.component !== "restricted").map((e) => e.data),
  GLOBAL_SALES as unknown as DashboardData,
];

const payloads = dashboards.flatMap((data) => {
  const geographies = usedGeographies(data.blocks);
  return data.blocks.map((block): [string, BlockPayload] => [
    `${data.name}/${block.id}`,
    blockPayload(data, block.id, LOOK, { geographies }) as BlockPayload,
  ]);
});

const tierIndexes = (html: string) =>
  [...html.matchAll(/class="hm-v ([^"]*)"/g)].flatMap((m) =>
    [...(m[1] ?? "").matchAll(/\bhm-l(\d+)\b/g)].map((l) => Number(l[1])),
  );

describe.each(payloads)("renderBlock on %s", { timeout: 30_000 }, (_, payload) => {
  const geographies = usedGeographies([payload.block]);

  it("draws a chart for every block tier", () => {
    const indexes = tierIndexes(renderBlock(payload, { width: "tiers", geographies }));
    if (indexes.length === 0 || payload.block.type === "map") return;
    expect([...new Set(indexes)].toSorted((a, b) => a - b)).toEqual(BLOCK_TIERS.map((_, i) => i));
  });

  it("draws one drawing at an exact width", () => {
    for (const width of WIDTHS) {
      const indexes = tierIndexes(renderBlock(payload, { width, geographies }));
      expect(indexes.every((i) => i === 0)).toBe(true);
    }
  });

  it("formats only the range texts its payload carries, at every block width", () => {
    const data = payloadDashboard(payload);
    const ladders: (readonly LayoutTier[])[] = [
      BLOCK_TIERS,
      ...WIDTHS.flatMap((w) => [
        [{ min: 0, content: w, page: 0, grid: false, mobile: false }],
        [{ min: 0, content: w, page: 0, grid: false, mobile: true }],
      ]),
    ];
    for (const layouts of ladders) {
      const { ranges } = recordRanges(() =>
        gridItems(data.blocks, {
          data,
          theme: themeFor(payload.look.palette),
          paint: cssPaint,
          layouts,
          geographies,
        }),
      );
      for (const key of Object.keys(ranges)) expect(payload.texts.ranges).toHaveProperty([key]);
    }
  }, 30_000);
});

describe("renderBlock", { timeout: 30_000 }, () => {
  const [, dated] =
    payloads.find(([, p]) => {
      const html = renderBlock(p, { width: "tiers" });
      return Object.values(p.texts.ranges).some((text) => html.includes(text));
    }) ??
    (() => {
      throw new Error("no payload that shows a range text");
    })();
  const marked: BlockPayload = {
    ...dated,
    texts: {
      ranges: Object.fromEntries(
        Object.keys(dated.texts.ranges).map((key, i) => [key, `server range ${i}`]),
      ),
    },
  };

  it("draws the payload's range texts and leaves no trace of them", () => {
    const { result, ranges } = recordRanges(() => {
      const html = renderBlock(marked, { width: "tiers" });
      formatRange(new Date("2026-01-01"), new Date("2026-01-31"), "en-US", {
        day: true,
        year: true,
      });
      return html;
    });
    expect(result).toMatch(/server range \d/);
    expect(Object.values(ranges)).toEqual(["Jan 1 – 31, 2026"]);
    expect(renderBlock(dated, { width: "tiers" })).not.toContain("server range");
  });

  it("draws a chart at the exact width it is given, down to the narrowest it can draw", () => {
    const [, line] = payloads.find(([, p]) => p.block.type === "line") as [string, BlockPayload];
    const inset = 2 * themeFor(line.look.palette).density.cardPadding + 2;
    const width = (html: string) => Number(/<svg [^>]*width="(\d+)"/.exec(html)?.[1]);
    expect(width(renderBlock(line, { width: 640.7 }))).toBe(640 - inset);
    expect(width(renderBlock(line, { width: 190 }))).toBe(190 - inset);
    for (const narrow of [MIN_BLOCK_WIDTH - 0.5, 33, 1, 0, -40]) {
      expect(width(renderBlock(line, { width: narrow }))).toBe(MIN_BLOCK_WIDTH - inset);
    }
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => renderBlock(line, { width: invalid })).toThrow(RangeError);
    }
  });

  it("never draws a negative or non-numeric size, at any width", () => {
    const invalid =
      /\b(?:width|height|r|rx|ry)="-[\d.]+"|="[^"]*\b(?:NaN|Infinity)\b|(?:^|[;{\s])(?:width|height|max-height|min-height):-\d/;
    for (const [id, payload] of payloads) {
      for (const width of [1, 33, 81, MIN_BLOCK_WIDTH, 121]) {
        expect(renderBlock(payload, { width }), `${id} at ${width}`).not.toMatch(invalid);
      }
    }
  });

  it("leaves text that looks like a container query as it is", () => {
    const [, line] = payloads.find(([, p]) => p.block.type === "line") as [string, BlockPayload];
    const title = "Share (max-width:599.98px)";
    const titled = { ...line, block: { ...line.block, title } } as BlockPayload;
    for (const width of ["tiers", 500] as const) {
      expect(renderBlock(titled, { width })).toContain(title);
    }
  });

  it("draws a lone KPI across its whole card with its own comparison note", () => {
    const [, kpi] = payloads.find(([, p]) => p.block.type === "kpi" && p.block.previous) as [
      string,
      BlockPayload,
    ];
    for (const width of ["tiers", 333] as const) {
      const html = renderBlock(kpi, { width });
      expect(html).toMatch(/class="hm-strip[^"]*" style="--span:\d+;--cols:1/);
      expect(html).not.toContain("hm-strip-period");
      expect(html).toMatch(/<div class="hm-kpi-note-m"><span>/);
    }
    const [, up] = payloads.find(([id]) => id.startsWith("kpi-up-good/")) as [string, BlockPayload];
    expect(renderBlock(up, { width: 280 })).not.toMatch(/\bhm-db0\b/);
  });
});

describe("blockStyles", () => {
  it("declares the theme on the shadow root's host, never on the page", () => {
    for (const [id, payload] of payloads) {
      for (const width of ["tiers", 500] as const) {
        const css = blockStyles(payload, width);
        expect(css, id).not.toMatch(/:root|(^|[\s}])(body|html)\{|@font-face/);
        expect(css, id).toContain(":host{color-scheme:light;");
        expect(css, id).toContain(":host([data-theme=dark]){color-scheme:dark;");
        expect(css, id).toContain(":host(:not([data-theme=light])){color-scheme:dark;");
      }
    }
  });

  it("shows each block tier from its own width and the viewport, and the one drawing of an exact width always", () => {
    const [, payload] = payloads[0] as [string, BlockPayload];
    const tiers = blockStyles(payload, "tiers");
    expect(new Set(BLOCK_TIERS.map((t) => `${t.media}${t.mobile}`))).toEqual(
      new Set([`(not ${PHONE_VIEWPORT})false`, `${PHONE_VIEWPORT}true`]),
    );
    for (const [i, tier] of BLOCK_TIERS.entries()) {
      const upper = BLOCK_TIERS.slice(0, i).findLast((t) => t.media === tier.media);
      const query = [
        ...(tier.min > 0 ? [`(not (width<${tier.min}px))`] : []),
        ...(upper ? [`(width<${upper.min}px)`] : []),
      ].join(" and ");
      const start = tiers.indexOf(`@media ${tier.media}{@container hm ${query}{.hm-page{`);
      expect(start, query).toBeGreaterThanOrEqual(0);
      expect(tiers.slice(start, tiers.indexOf("}}", start))).toContain(`.hm-l${i}{display:block}`);
    }
    for (const [id, p] of payloads) {
      expect(blockStyles(p, "tiers") + renderBlock(p, { width: "tiers" }), id).not.toMatch(
        /max-width:\d+\.98px/,
      );
    }
    const exact = blockStyles(payload, 500);
    expect(exact).toContain("}.hm-l0{display:block}");
    expect(exact).not.toContain(".hm-l1{");
  });

  it("draws a narrow block in the phone layout only on a phone", () => {
    const kpi = payloads.find(([, p]) => p.block.type === "kpi")?.[1] as BlockPayload;
    const phoneRule = ".hm-kpi-value{font-size:20px";
    expect(blockStyles(kpi, 300, false)).not.toContain(phoneRule);
    expect(blockStyles(kpi, 300, true)).toContain(phoneRule);
    expect(blockStyles(kpi, 700, true)).toContain(phoneRule);
    expect(blockStyles(kpi, 300)).not.toContain(phoneRule);
  });
});
