import { FONT_FILES } from "../../../hatchmark/src/render/page.js";
import { DEFAULT_THEME } from "../../../hatchmark/src/render/theme.js";
import { ASSETS, assetUrl } from "./assets.js";

let registered = false;

export function registerFonts(): void {
  if (registered || typeof FontFace === "undefined") return;
  registered = true;
  for (const font of FONT_FILES) {
    const name = ASSETS.fonts[font.file];
    if (name === undefined) continue;
    document.fonts.add(
      new FontFace(DEFAULT_THEME.font.family, `url("${assetUrl(name)}") format("woff2")`, {
        weight: String(font.weight),
        unicodeRange: font.unicodeRange,
        display: "swap",
      }),
    );
  }
}
