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
  renderDashboardPage,
  THEME_NAMES,
  themeFor,
} from "../../src/render/index.js";
import editorial from "../../src/render/themes/editorial.json" with { type: "json" };
import palettes from "../../src/render/themes/palettes.json" with { type: "json" };
import { loadProject, projectConfigSchema } from "../../src/spec/index.js";
import { CONFIG } from "../spec/helpers.js";
import { toYaml } from "../yaml.js";

const ASSETS = { runtime: "hatchmark.js", fonts: {} };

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
    expect(THEME_NAMES).toEqual(["default", "editorial"]);
    for (const theme of THEME_NAMES)
      expect(projectConfigSchema.safeParse({ ...CONFIG, theme }).success, theme).toBe(true);
    for (const theme of ["dark", "Editorial", "custom"])
      expect(projectConfigSchema.safeParse({ ...CONFIG, theme }).success, theme).toBe(false);
  });

  it("draws a project's pages with the theme its hatchmark.yaml names", async () => {
    for (const [theme, expected] of [
      ["editorial", themeFor("editorial")],
      ["default", DEFAULT_THEME],
    ] as const) {
      const { project } = await load({ ...CONFIG, theme });
      if (project === undefined) throw new Error("project did not load");
      expect(pageLook(project).theme, theme).toBe(expected);
    }
  });

  it("reads type, colour, spacing and chart styling from the theme's tokens", () => {
    const theme = themeFor("editorial");
    expect(theme.name).toBe(editorial.name);
    expect(theme.type.title.size).toBe(editorial.type.title.size);
    expect(theme.color.dark.card).toBe(editorial.color.dark.card);
    expect(theme.density).toEqual(editorial.density.compact);
    expect(theme.radius).toEqual(editorial.radius);
    expect(theme.target.line.width).toBe(editorial.chart.target.line.width);
  });

  it("names the theme in the footer and layers a palette over it", () => {
    const theme = themeFor("editorial", "fern");
    expect(colorValue(theme, "light", "c1")).toBe(palettes.palettes.fern.data.light.categorical[0]);
    expect(colorValue(theme, "light", "card")).toBe(editorial.color.light.card);
    const html = renderDashboardPage(SALES, { assets: ASSETS, theme });
    expect(html).toContain("Hatchmark \u00B7 Editorial theme, Fern palette");
  });
});
