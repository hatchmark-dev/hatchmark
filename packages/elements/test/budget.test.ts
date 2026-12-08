import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { bundledAssets, elementFiles } from "../../hatchmark/src/cli/commands/build.js";
import { GEOGRAPHIES } from "../../hatchmark/src/spec/units.js";

const BUDGET = 130_000;

async function firstLoad(): Promise<{ files: string[]; bytes: number }> {
  const { assetsFrom } = await bundledAssets();
  const served = await elementFiles(assetsFrom("").fonts, GEOGRAPHIES);
  const entry = [...served.keys()].find((name) =>
    /\/hatchmark-elements\.[0-9a-f]{10}\.js$/.test(name),
  );
  if (entry === undefined) throw new Error("the build wrote no served script");
  const dir = entry.slice(0, entry.lastIndexOf("/") + 1);
  const seen = new Set<string>();
  let bytes = 0;
  const visit = (name: string) => {
    const content = served.get(name);
    if (seen.has(name) || content === undefined) return;
    seen.add(name);
    const text = new TextDecoder().decode(content);
    bytes += gzipSync(text).length;
    for (const [, next] of text.matchAll(
      /(?:^|[;}\s])import\s*(?:[\w$*{},\s]+from\s*)?"\.\/([^"]+)"/g,
    ))
      if (next) visit(dir + next);
  };
  visit(entry);
  return { files: [...seen], bytes };
}

describe("the served <hatchmark-chart> script", () => {
  it("loads within its gzipped budget before any palette, map, cohort, heatmap or table search is drawn, as a build with every geography writes it", async () => {
    const { files, bytes } = await firstLoad();
    expect(
      files.some((f) =>
        /-(map|cohort|heatmap|palettes|focus|insets|us-tiles|world-parts|table-view)\./.test(f),
      ),
      files.join(" "),
    ).toBe(false);
    expect(bytes).toBeLessThanOrEqual(BUDGET);
  });
});
