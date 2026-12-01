import { SaxesParser } from "saxes";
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
const ACTIVE_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "embed",
  "object",
  "handler",
]);

/** Why an icon file cannot be used, such as "is not a PNG image"; undefined otherwise. */
export function faviconProblem(
  file: FaviconFile,
  bytes: Uint8Array,
  text: string,
): string | undefined {
  if (file.endsWith(".svg")) return svgProblem(text) ?? activeSvgProblem(text);
  if (file.endsWith(".png")) return isPng(bytes) ? undefined : "is not a complete PNG image";
  return isIco(bytes) ? undefined : "is not a complete ICO image";
}

function activeSvgProblem(source: string): string | undefined {
  const parser = new SaxesParser({ xmlns: true });
  let found: string | undefined;
  parser.on("opentag", (tag) => {
    if (found !== undefined) return;
    if (ACTIVE_ELEMENTS.has(tag.local.toLowerCase())) {
      found = `<${tag.local}>`;
      return;
    }
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.local.toLowerCase().startsWith("on"))
        found = `the ${attribute.local} attribute`;
      else if (/javascript:/i.test(printable(attribute.value))) {
        found = "a javascript: link";
      }
      if (found !== undefined) return;
    }
  });
  parser.write(source.replace(/^\uFEFF/, "")).close();
  return found === undefined ? undefined : `contains ${found}, which could run as a script`;
}

const printable = (value: string) =>
  [...value].filter((c) => (c.codePointAt(0) ?? 0) > 0x20).join("");

const u32 = (bytes: Uint8Array, at: number, little: boolean) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, little);

const i32 = (bytes: Uint8Array, at: number) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(at, true);

const u16 = (bytes: Uint8Array, at: number) => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);

const BIT_COUNTS = new Set([1, 4, 8, 16, 24, 32]);

function isDib(image: Uint8Array): boolean {
  if (image.length < 40 || u32(image, 0, true) !== 40) return false;
  const width = i32(image, 4);
  const height = i32(image, 8);
  const bits = u16(image, 14);
  const compression = u32(image, 16, true);
  if (width <= 0 || height <= 0 || height % 2 !== 0 || u16(image, 12) !== 1) return false;
  if (!BIT_COUNTS.has(bits) || (compression !== 0 && compression !== 3)) return false;
  const masks = compression === 3 ? 12 : 0;
  const colors = bits <= 8 ? (u32(image, 32, true) || 2 ** bits) * 4 : 0;
  const rows = height / 2;
  const pixels = Math.floor((width * bits + 31) / 32) * 4 * rows;
  return image.length >= 40 + masks + colors + pixels;
}

const ascii = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 8 || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return false;
  let at = 8;
  let data = false;
  for (let index = 0; at + 12 <= bytes.length; index++) {
    const length = u32(bytes, at, false);
    const type = ascii(bytes, at + 4);
    const end = at + 12 + length;
    if (end > bytes.length) return false;
    if (index === 0) {
      if (type !== "IHDR" || length !== 13) return false;
      if (u32(bytes, at + 8, false) === 0 || u32(bytes, at + 12, false) === 0) return false;
    }
    if (type === "IDAT" && length > 0) data = true;
    if (type === "IEND") return data && length === 0;
    at = end;
  }
  return false;
}

function isIco(bytes: Uint8Array): boolean {
  if (bytes.length < 6 || bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 1 || bytes[3] !== 0) {
    return false;
  }
  const count = (bytes[4] ?? 0) | ((bytes[5] ?? 0) << 8);
  const directory = 6 + 16 * count;
  if (count === 0 || bytes.length < directory) return false;
  for (let i = 0; i < count; i++) {
    const entry = 6 + 16 * i;
    const size = u32(bytes, entry + 8, true);
    const offset = u32(bytes, entry + 12, true);
    if (size < 8 || offset < directory || offset + size > bytes.length) return false;
    const image = bytes.subarray(offset, offset + size);
    if (!(PNG_SIGNATURE.every((b, j) => image[j] === b) ? isPng(image) : isDib(image))) {
      return false;
    }
  }
  return true;
}

/** Whether a file name looks meant as an icon: favicon.* or apple-touch-icon.*, any case. */
export function looksLikeFavicon(name: string): boolean {
  return /^(?:favicon|apple-touch-icon)\.[^./\\]+$/i.test(name);
}
