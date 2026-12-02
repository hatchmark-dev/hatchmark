import {
  type InlineToken,
  inlineTokens,
  markdownBlocks,
  textReferences,
} from "@hatchmark/render/spec/text.js";
import { expect, it } from "vitest";

function visible(markdown: string): string[] {
  const walk = (tokens: InlineToken[]): string[] =>
    tokens.flatMap((t) => (t.kind === "ref" ? [t.raw] : t.kind === "text" ? [] : walk(t.children)));
  return markdownBlocks(markdown).flatMap((b) =>
    ("items" in b ? b.items : [b.text]).flatMap((part) => walk(inlineTokens(part))),
  );
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const PIECES = [
  "[",
  "]",
  "(",
  ")",
  "](",
  " ",
  "a",
  "**",
  "\\",
  "\n",
  "\n\n",
  "\n- ",
  "\n1. ",
  "\n    - ",
  "\r\n",
  "\r\n\r\n",
  "\n\u00A0\n",
  "\t",
  "x)",
  "{{",
  "}}",
];

it("plans every reference the renderer draws, over random markdown", () => {
  const rand = random(7);
  const missed: string[] = [];
  for (let n = 0; n < 20_000; n++) {
    let markdown = "";
    let k = 0;
    const length = 3 + Math.floor(rand() * 12);
    for (let i = 0; i < length; i++) {
      markdown += rand() < 0.25 ? `{{m${k++}}}` : PIECES[Math.floor(rand() * PIECES.length)];
    }
    const planned = new Set(textReferences(markdown).map((r) => r.raw));
    if (visible(markdown).some((raw) => !planned.has(raw))) missed.push(JSON.stringify(markdown));
  }
  expect(missed.slice(0, 5)).toEqual([]);
});
