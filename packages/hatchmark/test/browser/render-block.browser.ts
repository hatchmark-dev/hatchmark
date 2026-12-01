/// <reference lib="dom" />
import { build } from "esbuild";
import { type Browser, type BrowserType, chromium, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { DashboardData } from "../../src/compiler/dashboard-data.js";
import { usedGeographies } from "../../src/geo/index.js";
import {
  type BlockOptions,
  type BlockPayload,
  blockPayload,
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
});
