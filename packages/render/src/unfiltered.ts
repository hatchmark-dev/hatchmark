import type { BlockCommon } from "./compiler/dashboard-data.js";
import { esc } from "./svg.js";

/** A block's line saying which of the page's select filters leave it as it is, or nothing. */
export function unfilteredNote(block: BlockCommon): string {
  if (block.unfiltered === undefined || block.unfiltered.length === 0) return "";
  const filters = new Intl.ListFormat("en", { type: "disjunction" }).format(block.unfiltered);
  return `<p class="hm-unfiltered">Not filtered by ${esc(filters)}</p>`;
}
