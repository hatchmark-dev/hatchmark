/// <reference lib="dom" />

import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  BLOCK_TIERS,
  type BlockOptions,
  type BlockPayload,
  blockPayload,
  blockStyles,
  renderBlock,
} from "@hatchmark/render/index.js";
import { build } from "esbuild";
import { type Browser, type BrowserType, chromium, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { usedGeographies } from "../../src/geo/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const WIDTHS: BlockOptions["width"][] = ["tiers", 333, 640, 1111];

const cases = [
  ...GALLERY.filter((e) => e.component !== "restricted").map((e) => e.data),
  GLOBAL_SALES as unknown as DashboardData,
].flatMap((data) => {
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
});

async function rendererScript(): Promise<string> {
  const out = await build({
    stdin: {
      contents:
        'import { renderBlock } from "@hatchmark/render/block.js"; globalThis.renderBlock = renderBlock;',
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

  it("shows exactly the tier's drawing at any fractional width, takes the phone layout in a viewport under 600 px, and a lone KPI fills its card", async () => {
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
    const wide = BLOCK_TIERS.filter((t) => !t.mobile);
    const widths = wide.filter((t) => t.min > 0).flatMap((t) => [t.min - 1, t.min - 1 / 64, t.min]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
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
            return {
              width,
              shown: visible.map((v) => [...v.classList].filter((c) => /^hm-l\d+$/.test(c))),
            };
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
        const phone = mount(kpis[0] as string);
        phone.id = "phone";
        const notes = [333, 599, 599.984375].map((width) => {
          phone.style.width = `${width}px`;
          const note = phone.shadowRoot?.querySelector(".hm-kpi-note-m") as Element;
          return { width, phone: getComputedStyle(note).display !== "none" };
        });
        return { shown, tiles, notes };
      },
      { charts, kpis, widths },
    );
    const tierAt = (width: number) =>
      `hm-l${BLOCK_TIERS.indexOf(wide.find((t) => t.min <= width) as (typeof BLOCK_TIERS)[number])}`;
    expect(
      result.shown.filter(
        ({ width, shown }) => shown.length !== 1 || !shown[0]?.includes(tierAt(width)),
      ),
    ).toEqual([]);
    expect(result.notes.filter((n) => n.phone)).toEqual([]);
    const viewports = [];
    for (const width of [599, 600]) {
      await page.setViewportSize({ width, height: 800 });
      viewports.push({
        width,
        phone: await page.evaluate(() => {
          const host = document.getElementById("phone") as HTMLElement;
          host.style.width = "333px";
          const note = host.shadowRoot?.querySelector(".hm-kpi-note-m") as Element;
          return getComputedStyle(note).display !== "none";
        }),
      });
    }
    expect(viewports).toEqual([
      { width: 599, phone: true },
      { width: 600, phone: false },
    ]);
    for (const tile of result.tiles) {
      expect(tile.card - tile.tile).toBeLessThanOrEqual(4);
      expect(tile.period).toBe(false);
    }
  });
});
