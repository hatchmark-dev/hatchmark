/** The files of a build the served script loads, by name relative to the script itself. */
export interface ServedAssets {
  fonts: Record<string, string>;
  geo: Record<string, string>;
}

declare const __HATCHMARK_ASSETS__: ServedAssets;

/** Filled in by hatchmark build when it writes the script, once the file names are hashed. */
export const ASSETS: ServedAssets = __HATCHMARK_ASSETS__;

export const assetUrl = (name: string): string => new URL(name, import.meta.url).href;
