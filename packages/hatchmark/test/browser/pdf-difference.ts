import { inflateSync } from "node:zlib";

const SPAN = 24;

interface PdfObject {
  id: string;
  dictionary: string;
  stream?: { start: number; end: number };
}

function shown(bytes: Uint8Array, at: number): string {
  const part = Buffer.from(bytes.subarray(Math.max(0, at - SPAN), at + SPAN));
  const hex = part.toString("hex").replace(/(..)(?!$)/g, "$1 ");
  const text = part.toString("latin1").replace(/[^\x20-\x7e]/g, ".");
  return `${hex}\n      ${JSON.stringify(text)}`;
}

function objectFrom(text: string, id: string, start: number): PdfObject | undefined {
  const end = text.indexOf("endobj", start);
  if (end === -1) return undefined;
  const body = text.slice(start, end);
  const opened = /stream\r?\n/.exec(body);
  const closed = body.lastIndexOf("endstream");
  const head = opened === null ? body : body.slice(0, opened.index);
  const dictionary = head
    .slice(head.indexOf("obj") + 3)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  if (opened === null || closed === -1) return { id, dictionary };
  const stream = {
    start: start + opened.index + opened[0].length,
    end: start + body.slice(0, closed).replace(/\r?\n$/, "").length,
  };
  return { id, dictionary, stream };
}

function objectAround(text: string, at: number): PdfObject | undefined {
  const last = [...text.slice(0, at + 1).matchAll(/(?<![\d.])(\d+) (\d+) obj\b/g)].at(-1);
  if (last === undefined || text.indexOf("endobj", last.index) + "endobj".length <= at)
    return undefined;
  return objectFrom(text, `${last[1]} ${last[2]}`, last.index);
}

function objectNamed(text: string, id: string): PdfObject | undefined {
  const found = new RegExp(`(?<![\\d.])${id} obj\\b`).exec(text);
  return found === null ? undefined : objectFrom(text, id, found.index);
}

function firstDifference(a: Uint8Array, b: Uint8Array): number {
  const shorter = Math.min(a.length, b.length);
  for (let i = 0; i < shorter; i++) if (a[i] !== b[i]) return i;
  return shorter;
}

function decoded(bytes: Uint8Array, object: PdfObject): Buffer | undefined {
  if (object.stream === undefined) return undefined;
  const raw = Buffer.from(bytes.subarray(object.stream.start, object.stream.end));
  if (!object.dictionary.includes("/FlateDecode")) return raw;
  try {
    return inflateSync(raw);
  } catch {
    return undefined;
  }
}

export function pdfDifference(a: Uint8Array, b: Uint8Array): string | undefined {
  if (Buffer.from(a).equals(Buffer.from(b))) return undefined;
  const at = firstDifference(a, b);
  const object = objectAround(Buffer.from(a).toString("latin1"), at);
  const lines = [
    `sizes ${a.length} and ${b.length} bytes; first difference at byte ${at}`,
    object === undefined
      ? "outside every object: the header, cross-reference table or trailer"
      : `in object ${object.id}: ${object.dictionary}`,
    `  first:  ${shown(a, at)}`,
    `  second: ${shown(b, at)}`,
  ];
  if (object?.stream === undefined) return lines.join("\n");
  const other = objectNamed(Buffer.from(b).toString("latin1"), object.id);
  const streamA = decoded(a, object);
  const streamB = other === undefined ? undefined : decoded(b, other);
  if (streamA === undefined || streamB === undefined) return lines.join("\n");
  if (streamA.equals(streamB)) {
    lines.push("the decoded streams match; only their compressed bytes differ");
    return lines.join("\n");
  }
  const inner = firstDifference(streamA, streamB);
  lines.push(
    `decoded stream: ${streamA.length} and ${streamB.length} bytes; first difference at byte ${inner}`,
    `  first:  ${shown(streamA, inner)}`,
    `  second: ${shown(streamB, inner)}`,
  );
  return lines.join("\n");
}
