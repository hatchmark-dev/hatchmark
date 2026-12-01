import { svgProblem } from "./svg.js";

/** The icon files a project gives its pages by placing them next to hatchmark.yaml. */
export const FAVICON_FILES = [
  "favicon.ico",
  "favicon.png",
  "favicon.svg",
  "apple-touch-icon.png",
] as const;

export type FaviconFile = (typeof FAVICON_FILES)[number];

/** Largest icon file accepted. */
export const FAVICON_LIMIT = 256 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Why an icon file cannot be used, such as "is not a PNG image"; undefined otherwise. */
export function faviconProblem(
  file: FaviconFile,
  bytes: Uint8Array,
  text: string,
): string | undefined {
  if (file.endsWith(".svg")) return svgProblem(text);
  if (file.endsWith(".png")) {
    return PNG_SIGNATURE.every((b, i) => bytes[i] === b) ? undefined : "is not a PNG image";
  }
  const count = (bytes[4] ?? 0) | ((bytes[5] ?? 0) << 8);
  const ico = bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0 && count > 0;
  return ico && bytes.length >= 6 + 16 * count ? undefined : "is not an ICO image";
}

/** Whether a file name looks meant as an icon: favicon.* or apple-touch-icon.*, any case. */
export function looksLikeFavicon(name: string): boolean {
  return /^(?:favicon|apple-touch-icon)\.[^./\\]+$/i.test(name);
}
