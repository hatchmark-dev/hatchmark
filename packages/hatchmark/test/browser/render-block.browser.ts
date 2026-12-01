/// <reference lib="dom" />
import { build } from "esbuild";
import { type Browser, type BrowserType, chromium, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { DashboardData } from "../../src/compiler/dashboard-data.js";
import { usedGeographies } from "../../src/geo/index.js";
import {
  BLOCK_TIERS,
  type BlockOptions,
  type BlockPayload,
  blockPayload,
  blockStyles,
  renderBlock,
} from "../../src/render/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const WIDTHS: BlockOptions["width"][] = ["tiers", 333, 640, 1111];

const cases = [...GALLERY.map((e) => e.data), GLOBAL_SALES as unknown as DashboardData].flatMap(
  (data) => {
    const geographies = usedGeographies(data.blocks);
    return data.blocks.flatMap((block) => {
      const payload = blockPayload(data, block.id, { palette: "bluebell" }, { geographies });
      if (payload === undefined) throw new Error(block.id);
      const options = (width: BlockOptions["width"]): BlockOptions =>
        block.type === "map" ? { width, geographies } : { width };
      return WIDTHS.map((width) => ({
        id: `${data.name}/${block.id} at ${width}`,
        payload,
        options: options(width),
      }));
    });
  },
);

async function rendererScript(): Promise<string> {
  const out = await build({
    stdin: {
      contents:
        'import { renderBlock } from "../../src/render/block.js"; globalThis.renderBlock = renderBlock;',
      resolveDir: new URL(".", import.meta.url).pathname,
      loader: "ts",
    },
    bundle: true,
    format: "iife",
    write: false,
  });
  return out.outputFiles[0]?.text ?? "";
}

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])("renderBlock in %s", (_, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("draws every block byte-identical to Node, at every block width", async () => {
    const page = await browser.newPage();
    await page.addScriptTag({ content: await rendererScript() });
    const drawn = await page.evaluate(
      (all) =>
        all.map(({ payload, options }) =>
          (
            globalThis as unknown as {
              renderBlock: (p: BlockPayload, o: BlockOptions) => string;
            }
          ).renderBlock(payload, options),
        ),
      cases.map(({ payload, options }) => ({ payload, options })),
    );
    for (const [i, { id, payload, options }] of cases.entries()) {
      expect(drawn[i], id).toBe(renderBlock(payload, options));
    }
  });

  it("shows exactly one drawing of each chart at any fractional width, and a lone KPI fills its card", async () => {
    const pick = (test: (p: BlockPayload) => boolean) =>
      cases.find(({ payload }) => test(payload))?.payload as BlockPayload;
    const charts = [
      pick((p) => p.block.type === "line" && !p.block.facet && !p.block.grains),
      pick((p) => p.block.type === "bar" && p.block.facet !== undefined),
    ].map((p) => `<style>${blockStyles(p, "tiers")}</style>${renderBlock(p, { width: "tiers" })}`);
    const kpi = pick((p) => p.block.type === "kpi" && p.block.previous !== undefined);
    const kpis = ["tiers", 333].map(
      (width) =>
        `<style>${blockStyles(kpi, width as BlockOptions["width"])}</style>${renderBlock(kpi, { width: width as BlockOptions["width"] })}`,
    );
    const widths = BLOCK_TIERS.filter((t) => t.min > 0).flatMap((t) => [
      t.min - 1,
      t.min - 1 / 64,
      t.min,
    ]);
    const page = await browser.newPage();
    const result = await page.evaluate(
      ({ charts, kpis, widths }) => {
        const mount = (markup: string) => {
          const host = document.body.appendChild(document.createElement("div"));
          (host.attachShadow({ mode: "open" }) as ShadowRoot).innerHTML = markup;
          return host;
        };
        const shown = charts.map(mount).flatMap((host) =>
          widths.map((width) => {
            host.style.width = `${width}px`;
            const figure = host.shadowRoot?.querySelector("figure.hm-chart");
            const visible = [...(figure?.querySelectorAll(".hm-v") ?? [])].filter(
              (v) => getComputedStyle(v).display !== "none",
            );
            return { width, count: visible.length };
          }),
        );
        const tiles = kpis.map(mount).map((host) => {
          host.style.width = "333px";
          const root = host.shadowRoot as ShadowRoot;
          return {
            card: host.getBoundingClientRect().width,
            tile: root.querySelector(".hm-kpi")?.getBoundingClientRect().width ?? 0,
            period: root.querySelector(".hm-strip-period") !== null,
          };
        });
        return { shown, tiles };
      },
      { charts, kpis, widths },
    );
    expect(result.shown.filter(({ count }) => count !== 1)).toEqual([]);
    for (const tile of result.tiles) {
      expect(tile.card - tile.tile).toBeLessThanOrEqual(4);
      expect(tile.period).toBe(false);
    }
  });
});
