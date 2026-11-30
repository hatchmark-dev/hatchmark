import { describe, expect, it } from "vitest";
import { markdownBlocks } from "../../src/spec/index.js";

const FULL = process.env.HM_SWEEP === "full";
const ORACLE = /^ {0,3}(#{2,3})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const ALPHABET = [" ", "\t", "#", "a", "b"];
const PREFIXES = ["## ", "### ", "##\t", " ## ", "   ### "];

function* lines(maxLength: number) {
  for (let length = 0; length <= maxLength; length++) {
    for (let k = 0; k < ALPHABET.length ** length; k++) {
      let rest = "";
      for (let i = 0, x = k; i < length; i++, x = Math.floor(x / ALPHABET.length)) {
        rest += ALPHABET[x % ALPHABET.length];
      }
      for (const prefix of PREFIXES) yield prefix + rest;
    }
  }
}

describe(`## and ### headings match the CommonMark-style pattern (HM_SWEEP=full for longer lines)`, () => {
  it("reads the same level and text as a backtracking regex oracle", () => {
    const mismatches: string[] = [];
    for (const line of lines(FULL ? 7 : 5)) {
      const want = ORACLE.exec(line);
      const got = markdownBlocks(line).find((b) => b.kind === "h");
      const same =
        want === null
          ? got === undefined
          : got?.kind === "h" &&
            got.level === want[1]?.length &&
            got.text === (want[2] ?? "").trim();
      if (!same) mismatches.push(JSON.stringify(line));
    }
    expect(mismatches.slice(0, 10)).toEqual([]);
  });
});
