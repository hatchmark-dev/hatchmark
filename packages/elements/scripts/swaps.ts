import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "esbuild";

const LAZY_DIR = path.join(import.meta.dirname, "../src/lazy");

/** An import a bundle resolves to another module: its specifier, the importer's path ending and the module. */
export type Swap = [RegExp, string, string];

/** Palette, map, cohort and heatmap drawing and table search and pages, which a browser bundle loads on first use instead of carrying. */
export const LAZY: Swap[] = [
  [/^\.\/drawing\.js$/, "/elements/src/geo.ts", path.join(LAZY_DIR, "drawing.ts")],
  [/^\.\/themes\/palettes\.json$/, "/render/src/theme.ts", path.join(LAZY_DIR, "palettes.ts")],
  [/^\.\/map\.js$/, "/render/src/page.ts", path.join(LAZY_DIR, "map.ts")],
  [/^\.\/map\.js$/, "/render/src/cohort.ts", path.join(LAZY_DIR, "map.ts")],
  [/^\.\/cohort\.js$/, "/render/src/page.ts", path.join(LAZY_DIR, "cohort.ts")],
  [/^\.\/map\.js$/, "/render/src/heatmap.ts", path.join(LAZY_DIR, "map.ts")],
  [/^\.\/heatmap\.js$/, "/render/src/page.ts", path.join(LAZY_DIR, "heatmap.ts")],
  [
    /^\.\/geo\/(focus|insets|us-tiles|world-parts)\.js$/,
    "/render/src/page.ts",
    path.join(LAZY_DIR, "map.ts"),
  ],
  [/^\.\/map\.js$/, "/render/src/interact/mount.ts", path.join(LAZY_DIR, "map.ts")],
  [/^\.\/cohort\.js$/, "/render/src/interact/mount.ts", path.join(LAZY_DIR, "grid.ts")],
  [/^\.\/table-view\.js$/, "/render/src/interact/table.ts", path.join(LAZY_DIR, "table-view.ts")],
];

export function swapping(swaps: Swap[]): Plugin {
  return {
    name: "hatchmark-swaps",
    setup(b) {
      b.onLoad({ filter: /[\\/]lazy[\\/]palettes\.ts$/ }, async (args) => ({
        contents: await readFile(args.path, "utf8"),
        loader: "ts",
      }));
      for (const [filter, importer, target] of swaps) {
        b.onResolve({ filter }, (args) =>
          args.importer.split(path.sep).join("/").endsWith(importer) ? { path: target } : undefined,
        );
      }
    },
  };
}
