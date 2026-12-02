import type paletteTokens from "../../../render/src/themes/palettes.json";

/** The palettes theme.ts reads, filled once they load. */
export const tokens = { palettes: {} as (typeof paletteTokens)["palettes"] };
let loading: Promise<void> | undefined;

/** Fetches the palettes once, before a block of a palette other than the default is drawn. */
export function loadPalettes(): Promise<void> {
  loading ??= import("../../../render/src/themes/palettes.json").then((m) => {
    Object.assign(tokens.palettes, m.default.palettes);
  });
  return loading;
}
