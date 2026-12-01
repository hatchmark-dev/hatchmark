import { freshnessMessage } from "../../hatchmark/runtime/freshness.js";
import type { BlockPayload } from "../../hatchmark/src/render/payload.js";
import { esc } from "../../hatchmark/src/render/svg.js";
import {
  type ColorKey,
  colorValue,
  cssVar,
  DEFAULT_THEME,
  type Mode,
  modeRules,
  sizeCss,
} from "../../hatchmark/src/render/theme.js";

/** The space a chart holds while its payload loads, so the page does not jump when it arrives. */
export const PLACEHOLDER_HEIGHT = 320;

const KEYS: ColorKey[] = ["card", "cardAlt", "border", "text", "textMuted"];
const vars = (mode: Mode) =>
  KEYS.map((k) => `${cssVar(k)}:${colorValue(DEFAULT_THEME, mode, k)}`).join(";");
const t = DEFAULT_THEME;

/** Styles of the states drawn before or instead of a block: waiting, failed and late. */
export const SHELL_STYLES = [
  ...modeRules("host", vars("light"), vars("dark")),
  ":host{display:block}",
  `.hm-embed-box{box-sizing:border-box;min-height:${PLACEHOLDER_HEIGHT}px;padding:${t.density.cardPadding}px;border:1px solid var(--hm-border);border-radius:${t.radius.card}px;background:var(--hm-card);font:${t.type.body.weight} ${t.type.body.size}px/${t.type.body.lineHeight}px "${t.font.family}",${t.font.fallback};color:var(--hm-text-muted)}`,
  ".hm-embed-wait{background:var(--hm-card-alt)}",
  `.hm-embed-box h2{margin:0 0 4px;${sizeCss(t.type.title)};font-weight:500;color:var(--hm-text)}.hm-embed-box p{margin:0}`,
  `.hm-embed-late{margin:0 0 8px;${sizeCss(t.type.caption)};color:var(--hm-text-muted)}.hm-embed-late strong{font-weight:600;color:var(--hm-bad)}`,
].join("");

export const waiting = (): string =>
  `<style>${SHELL_STYLES}</style><div class="hm-embed-box hm-embed-wait" aria-busy="true"></div>`;

export const failed = (code: string, message: string): string =>
  `<style>${SHELL_STYLES}</style><section class="hm-embed-box" role="alert"><h2>This chart couldn't load</h2><p>${esc(code)}: ${esc(message)}</p></section>`;

/** serve's notice that the data is late, in the words of the page's banner. */
export function lateNotice(payload: BlockPayload): string {
  const fresh = payload.freshness;
  if (fresh?.late !== true) return "";
  const notice = freshnessMessage(
    { updated_at: fresh.updatedAt, stale_at: fresh.staleAt ?? null, last_run: null },
    Date.now(),
    payload.context.locale,
  );
  return notice === undefined
    ? ""
    : `<p class="hm-embed-late" role="status"><strong>${esc(notice.lead)}</strong> ${esc(notice.message)}</p>`;
}
