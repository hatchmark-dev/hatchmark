import { blockStyles, renderBlock } from "../../hatchmark/src/render/block.js";
import type { Geographies } from "../../hatchmark/src/render/chart.js";
import type { BlockPayload } from "../../hatchmark/src/render/payload.js";
import { esc, scriptJson } from "../../hatchmark/src/render/svg.js";

export { prepare as geographiesFor } from "./geo.js";

/**
 * The shadow root of a chart drawn on the server: every block tier with its styles, so the chart
 * shows at the right size before any script runs, and the payload, so the element redraws it at
 * its own width without fetching it again.
 */
export function chartShadowHtml(payload: BlockPayload, geographies?: Geographies): string {
  return `<script type="application/json" data-hm-payload>${scriptJson(payload)}</script><style>${blockStyles(payload, "tiers")}</style>${renderBlock(payload, { width: "tiers", ...(geographies ? { geographies } : {}) })}`;
}

/**
 * The shadow root of a chart the server leaves to the browser to draw, such as a map without its
 * boundaries: only the payload, so the element draws it without fetching it again.
 */
export function payloadShadowHtml(payload: BlockPayload): string {
  return `<script type="application/json" data-hm-payload>${scriptJson(payload)}</script>`;
}

/** A <hatchmark-chart> with a declarative shadow root, for any JavaScript server. */
export function renderChartHtml(
  payload: BlockPayload,
  options: { theme?: "light" | "dark"; geographies?: Geographies } = {},
): string {
  const theme = options.theme ? ` theme="${options.theme}" data-theme="${options.theme}"` : "";
  return `<hatchmark-chart block="${esc(`${payload.dashboard}.${payload.block.id}`)}"${theme}><template shadowrootmode="open">${chartShadowHtml(payload, options.geographies)}</template></hatchmark-chart>`;
}
