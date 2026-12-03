import { inflateSync } from "node:zlib";

const SPAN = 24;

interface PdfObject {
  id: string;
  head: string;
  stream?: Buffer;
}

function shown(bytes: Uint8Array, at: number): string {
  const part = Buffer.from(bytes.subarray(Math.max(0, at - SPAN), at + SPAN));
  const hex = part.toString("hex").replace(/(..)(?!$)/g, "$1 ");
  const text = part.toString("latin1").replace(/[^\x20-\x7e]/g, ".");
  return `${hex}\n      ${JSON.stringify(text)}`;
}

function firstDifference(a: Uint8Array, b: Uint8Array): number {
  const shorter = Math.min(a.length, b.length);
  for (let i = 0; i < shorter; i++) if (a[i] !== b[i]) return i;
  return shorter;
}

function headerAround(text: string, at: number): number | undefined {
  let found: number | undefined;
  for (const header of text.matchAll(/(?<![\d.])\d+ \d+ obj\b/g)) {
    if (header.index > at) break;
    found = header.index;
  }
  if (found === undefined) return undefined;
  const end = text.indexOf("endobj", found);
  return end !== -1 && at < end + "endobj".length ? found : undefined;
}

function objectAt(bytes: Uint8Array, text: string, start: number): PdfObject | undefined {
  const end = text.indexOf("endobj", start);
  if (end === -1) return undefined;
  const body = text.slice(start, end);
  const objAt = body.indexOf(" obj");
  const id = body.slice(0, objAt).slice(0, 40);
  const opened = /stream\r?\n/.exec(body);
  const closed = body.lastIndexOf("endstream");
  const dictionary = opened === null ? body : body.slice(0, opened.index);
  const head = dictionary
    .slice(objAt + " obj".length)
    .replace(/\s+/g, " ")
    .trim();
  if (opened === null || closed === -1) return { id, head };
  const from = start + opened.index + opened[0].length;
  const to = start + body.slice(0, closed).replace(/\r?\n$/, "").length;
  return { id, head, stream: Buffer.from(bytes.subarray(from, to)) };
}

function inflated(object: PdfObject): Buffer | undefined {
  if (object.stream === undefined || !object.head.includes("/FlateDecode")) return object.stream;
  try {
    return inflateSync(object.stream);
  } catch {
    return undefined;
  }
}

function objectLines(a: Uint8Array, b: Uint8Array, at: number): string[] {
  const textA = Buffer.from(a).toString("latin1");
  const start = headerAround(textA, at);
  if (start === undefined)
    return ["outside every object: the header, cross-reference table or trailer"];
  const first = objectAt(a, textA, start);
  const second = objectAt(b, Buffer.from(b).toString("latin1"), start);
  if (first === undefined) return [];
  const lines = [`in object ${first.id}: ${first.head.slice(0, 160)}`];
  if (second === undefined) return lines;
  if (first.id !== second.id) lines.push(`the second file has object ${second.id} here`);
  if (first.head !== second.head) lines.push("the dictionaries differ");
  if (first.stream === undefined || second.stream === undefined) return lines;
  if (first.stream.equals(second.stream)) return lines;
  const streamA = inflated(first);
  const streamB = inflated(second);
  if (streamA === undefined || streamB === undefined) return lines;
  if (streamA.equals(streamB)) {
    lines.push("the decoded streams match; only their compressed bytes differ");
    return lines;
  }
  const inner = firstDifference(streamA, streamB);
  lines.push(
    `decoded stream: ${streamA.length} and ${streamB.length} bytes; first difference at byte ${inner}`,
    `  first:  ${shown(streamA, inner)}`,
    `  second: ${shown(streamB, inner)}`,
  );
  return lines;
}

export function pdfDifference(a: Uint8Array, b: Uint8Array): string | undefined {
  if (Buffer.from(a).equals(Buffer.from(b))) return undefined;
  const at = firstDifference(a, b);
  const lines = [`sizes ${a.length} and ${b.length} bytes; first difference at byte ${at}`];
  let detail: string[];
  try {
    detail = objectLines(a, b, at);
  } catch (error) {
    detail = [`no object diagnosis: ${error instanceof Error ? error.message : String(error)}`];
  }
  const [where, ...rest] = detail;
  return [
    ...lines,
    ...(where === undefined ? [] : [where]),
    `  first:  ${shown(a, at)}`,
    `  second: ${shown(b, at)}`,
    ...rest,
  ].join("\n");
}
