import { FONT_FILES } from "../../hatchmark/src/render/page.js";
import { DEFAULT_THEME } from "../../hatchmark/src/render/theme.js";

const URLS: Record<string, URL> = {
  "IBMPlexSans-Regular-Latin1.woff2": new URL(
    "../../hatchmark/assets/fonts/IBMPlexSans-Regular-Latin1.woff2",
    import.meta.url,
  ),
  "IBMPlexSans-Regular-Latin2.woff2": new URL(
    "../../hatchmark/assets/fonts/IBMPlexSans-Regular-Latin2.woff2",
    import.meta.url,
  ),
  "IBMPlexSans-Medium-Latin1.woff2": new URL(
    "../../hatchmark/assets/fonts/IBMPlexSans-Medium-Latin1.woff2",
    import.meta.url,
  ),
  "IBMPlexSans-Medium-Latin2.woff2": new URL(
    "../../hatchmark/assets/fonts/IBMPlexSans-Medium-Latin2.woff2",
    import.meta.url,
  ),
  "IBMPlexSans-SemiBold-Latin1.woff2": new URL(
    "../../hatchmark/assets/fonts/IBMPlexSans-SemiBold-Latin1.woff2",
    import.meta.url,
  ),
  "IBMPlexSans-SemiBold-Latin2.woff2": new URL(
    "../../hatchmark/assets/fonts/IBMPlexSans-SemiBold-Latin2.woff2",
    import.meta.url,
  ),
};

let registered = false;

/**
 * Registers the IBM Plex Sans faces block layout is measured with on the document, once:
 * @font-face rules inside a shadow root are not applied in every browser.
 */
export function registerFonts(): void {
  if (registered || typeof FontFace === "undefined") return;
  registered = true;
  for (const font of FONT_FILES) {
    const url = URLS[font.file];
    if (url === undefined) continue;
    document.fonts.add(
      new FontFace(DEFAULT_THEME.font.family, `url("${url.href}") format("woff2")`, {
        weight: String(font.weight),
        unicodeRange: font.unicodeRange,
        display: "swap",
      }),
    );
  }
}
