import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SALES } from "../../gallery/variants.js";
import { pageLook } from "../../src/cli/commands/build.js";
import { nodeProjectHost } from "../../src/node/index.js";
import {
  colorValue,
  DEFAULT_THEME,
  FONT_FILES,
  renderDashboardPage,
  THEME_NAMES,
  themeFor,
} from "../../src/render/index.js";
import eastCoast from "../../src/render/themes/east-coast.json" with { type: "json" };
import palettes from "../../src/render/themes/palettes.json" with { type: "json" };
import { loadProject, projectConfigSchema } from "../../src/spec/index.js";
import { CONFIG } from "../spec/helpers.js";
import { toYaml } from "../yaml.js";

const ASSETS = {
  runtime: "hatchmark.js",
  fonts: Object.fromEntries(FONT_FILES.map((f) => [f.file, f.file])),
};

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function load(config: object) {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-theme-"));
  dirs.push(root);
  await writeFile(path.join(root, "hatchmark.yaml"), toYaml(config));
  return loadProject(nodeProjectHost(root));
}

describe("theme", () => {
  it("accepts only the bundled themes", () => {
    expect(THEME_NAMES).toEqual(["west-coast", "east-coast"]);
    for (const theme of THEME_NAMES)
      expect(projectConfigSchema.safeParse({ ...CONFIG, theme }).success, theme).toBe(true);
    for (const theme of ["default", "dark", "West Coast", "East-Coast"])
      expect(projectConfigSchema.safeParse({ ...CONFIG, theme }).success, theme).toBe(false);
  });

  it("draws a project's pages with the theme its hatchmark.yaml names", async () => {
    for (const [theme, expected] of [
      ["east-coast", themeFor("east-coast")],
      ["west-coast", DEFAULT_THEME],
    ] as const) {
      const { project } = await load({ ...CONFIG, theme });
      if (project === undefined) throw new Error("project did not load");
      expect(pageLook(project).theme, theme).toBe(expected);
    }
  });

  it("reads type, colour, spacing and chart styling from the theme's tokens", () => {
    const theme = themeFor("east-coast");
    expect(theme.name).toBe(eastCoast.name);
    expect(theme.type.title.size).toBe(eastCoast.type.title.size);
    expect(theme.color.dark.card).toBe(eastCoast.color.dark.card);
    expect(theme.density).toEqual({
      ...eastCoast.density.compact,
      gap: eastCoast.card.frame.columnGap,
    });
    expect(theme.radius).toEqual(eastCoast.radius);
    expect(theme.target.line.width).toBe(eastCoast.chart.target.line.width);
  });

  it("draws East Coast blocks under a rule with serif titles and figures, and leaves West Coast unruled", () => {
    const east = themeFor("east-coast");
    expect(east.font.display?.family).toBe("IBM Plex Serif");
    expect(east.frame?.paddingTop).toBe(eastCoast.card.frame.paddingTop);
    const html = renderDashboardPage(SALES, { assets: ASSETS, theme: east });
    expect(html).toContain('--hm-font-display:"IBM Plex Serif"');
    expect(html).toContain(".hm-kpi-value{font-family:var(--hm-font-display)}");
    const preloads = [...html.matchAll(/<link rel="preload" href="([^"]+)"/g)].map((m) => m[1]);
    expect(preloads.filter((url) => url?.includes("IBMPlexSerif"))).toHaveLength(2);
    const west = themeFor("west-coast");
    expect(west.frame).toBeUndefined();
    expect(west.font.display).toBeUndefined();
    expect(renderDashboardPage(SALES, { assets: ASSETS, theme: west })).not.toContain(
      "--hm-font-display",
    );
  });

  it("layers a palette over the theme and leaves the footer to the sources", () => {
    const theme = themeFor("east-coast", "fern");
    expect(colorValue(theme, "light", "c1")).toBe(palettes.palettes.fern.data.light.categorical[0]);
    expect(colorValue(theme, "light", "card")).toBe(eastCoast.color.light.card);
    const html = renderDashboardPage(SALES, { assets: ASSETS, theme });
    expect(html).toContain('<footer class="hm-footer"><span>Source: ');
    expect(html).not.toMatch(/East Coast|Fern palette/);
  });
});
