import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const DIR = path.join(import.meta.dirname, "../../hatchmark/assets/runtime/elements");
const BUDGET = 130_000;

async function firstLoad(): Promise<{ files: string[]; bytes: number }> {
  const names = await readdir(DIR);
  const seen = new Set<string>();
  let bytes = 0;
  const visit = async (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const text = await readFile(path.join(DIR, name), "utf8");
    bytes += gzipSync(text, { level: 9 }).length;
    for (const [, next] of text.matchAll(
      /(?:^|[;}\s])import\s*(?:[\w$*{},\s]+from\s*)?"\.\/([^"]+)"/g,
    )) {
      if (next && names.includes(next)) await visit(next);
    }
  };
  await visit("hatchmark-elements.js");
  return { files: [...seen], bytes };
}

describe("the served <hatchmark-chart> script", () => {
  it("loads within its gzipped budget before any palette, map, cohort or heatmap is drawn", async () => {
    const { files, bytes } = await firstLoad();
    expect(
      files.some((f) => /-(map|cohort|heatmap|palettes)\./.test(f)),
      files.join(" "),
    ).toBe(false);
    expect(bytes).toBeLessThanOrEqual(BUDGET);
  });
});
