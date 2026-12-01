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
  themeFor,
} from "../../src/render/index.js";
import palettes from "../../src/render/themes/palettes.json" with { type: "json" };
import westCoast from "../../src/render/themes/west-coast.json" with { type: "json" };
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
  it("has no theme setting in hatchmark.yaml", () => {
    expect(projectConfigSchema.safeParse(CONFIG).success).toBe(true);
    expect(projectConfigSchema.safeParse({ ...CONFIG, theme: "west-coast" }).success).toBe(false);
  });

  it("draws every project's pages with the West Coast tokens", async () => {
    const { project } = await load(CONFIG);
    if (project === undefined) throw new Error("project did not load");
    expect(pageLook(project).theme).toBe(DEFAULT_THEME);
  });

  it("reads type, colour, spacing and chart styling from the tokens", () => {
    const theme = themeFor();
    expect(theme.name).toBe(westCoast.name);
    expect(theme.type.title.size).toBe(westCoast.type.title.size);
    expect(theme.color.dark.card).toBe(westCoast.color.dark.card);
    expect(theme.density).toEqual(westCoast.density.compact);
    expect(theme.radius).toEqual(westCoast.radius);
    expect(theme.target.line.width).toBe(westCoast.chart.target.line.width);
  });

  it("sets every page in IBM Plex Sans alone", () => {
    const html = renderDashboardPage(SALES, { assets: ASSETS, theme: DEFAULT_THEME });
    expect(html).not.toContain("--hm-font-display");
    expect(html).not.toContain("IBMPlexSerif");
    const preloads = [...html.matchAll(/<link rel="preload" href="([^"]+)"/g)].map((m) => m[1]);
    expect(preloads).toEqual(
      FONT_FILES.filter((f) => f.file.endsWith("-Latin1.woff2")).map((f) => f.file),
    );
  });

  it("layers a palette over the theme and leaves the footer to the sources", () => {
    const theme = themeFor("fern");
    expect(colorValue(theme, "light", "c1")).toBe(palettes.palettes.fern.data.light.categorical[0]);
    expect(colorValue(theme, "light", "card")).toBe(westCoast.color.light.card);
    const html = renderDashboardPage(SALES, { assets: ASSETS, theme });
    expect(html).toContain('<footer class="hm-footer"><span>Source: ');
    expect(html).not.toMatch(/West Coast|Fern palette/);
  });
});
