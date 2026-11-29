import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SALES } from "../../gallery/variants.js";
import { nodeProjectHost } from "../../src/node/index.js";
import {
  colorValue,
  DEFAULT_THEME,
  paletteTheme,
  renderDashboardPage,
  renderIndexPage,
} from "../../src/render/index.js";
import palettes from "../../src/render/themes/palettes.json" with { type: "json" };
import { loadProject, PALETTE_NAMES, projectConfigSchema } from "../../src/spec/index.js";
import { CONFIG } from "../spec/helpers.js";
import { toYaml } from "../yaml.js";

const ASSETS = { runtime: "hatchmark.js", fonts: {} };
const LOGO =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#5b6b80"/></svg>';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function project(config: object, files: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-brand-"));
  dirs.push(root);
  for (const [name, text] of Object.entries({ "hatchmark.yaml": toYaml(config), ...files })) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  return loadProject(nodeProjectHost(root));
}

describe("palette", () => {
  it("names every palette in the tokens file, after default", () => {
    expect(PALETTE_NAMES).toEqual(["default", ...Object.keys(palettes.palettes)]);
  });

  it("is optional and accepts only the curated names", () => {
    expect(projectConfigSchema.safeParse(CONFIG).success).toBe(true);
    for (const palette of PALETTE_NAMES)
      expect(projectConfigSchema.safeParse({ ...CONFIG, palette }).success, palette).toBe(true);
    expect(projectConfigSchema.safeParse({ ...CONFIG, palette: "#4f3fd6" }).success).toBe(false);
  });

  it("swaps series, groups, map classes and the accent, and keeps every other token", () => {
    const theme = paletteTheme("iris");
    const tokens = palettes.palettes.iris;
    for (const mode of ["light", "dark"] as const) {
      expect(colorValue(theme, mode, "c1")).toBe(tokens.data[mode].categorical[0]);
      expect(colorValue(theme, mode, "f3")).toBe(tokens.data[mode].categoricalFill[2]);
      expect(colorValue(theme, mode, "cg1-2")).toBe(
        tokens.data.groups.families[0]?.[mode].stroke[1],
      );
      expect(colorValue(theme, mode, "seq5-1")).toBe(tokens.data[mode].sequentialClasses["5"][0]);
      expect(colorValue(theme, mode, "accent")).toBe(tokens.color[mode].accent);
      expect(colorValue(theme, mode, "div5-3")).toBe(colorValue(DEFAULT_THEME, mode, "div5-3"));
      for (const key of ["card", "text", "good", "bad", "context", "focus"] as const)
        expect(colorValue(theme, mode, key), key).toBe(colorValue(DEFAULT_THEME, mode, key));
    }
    expect(theme.font).toEqual(DEFAULT_THEME.font);
    expect(theme.radius).toEqual(DEFAULT_THEME.radius);
    expect(theme.density).toEqual(DEFAULT_THEME.density);
    expect(paletteTheme("default")).toBe(DEFAULT_THEME);
  });

  it("paints the page with the palette and names it in the footer", () => {
    const html = renderDashboardPage(SALES, { assets: ASSETS, theme: paletteTheme("berry") });
    expect(html).toContain(`--hm-c1:${palettes.palettes.berry.data.light.categorical[0]}`);
    expect(html).toContain(`--hm-accent:${palettes.palettes.berry.color.light.accent}`);
    expect(html).toContain("Hatchmark \u00B7 Default theme, Berry palette");
    expect(renderDashboardPage(SALES, { assets: ASSETS })).toContain(
      "Hatchmark \u00B7 Default theme<",
    );
  });
});

describe("brand logo", () => {
  it("replaces the header square on dashboards and the index as an image", () => {
    const page = renderDashboardPage(SALES, { assets: ASSETS, logo: LOGO });
    const index = renderIndexPage("Global Sales", [], { assets: ASSETS, logo: LOGO });
    for (const html of [page, index]) {
      expect(html).toContain(
        `<img class="hm-logo" src="data:image/svg+xml,${encodeURIComponent(LOGO)}" alt="">`,
      );
      expect(html).not.toContain('<span class="hm-logo"');
    }
    expect(renderDashboardPage(SALES, { assets: ASSETS })).toContain(
      '<span class="hm-logo" aria-hidden="true"></span>',
    );
  });

  it("keeps markup in the logo out of the page", () => {
    const hostile = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script>"></svg>';
    const html = renderDashboardPage(SALES, { assets: ASSETS, logo: hostile });
    expect(html).not.toContain("<script>alert");
    expect(html).toContain(encodeURIComponent(hostile));
  });

  it("loads the SVG named by brand.logo", async () => {
    const { project: loaded, diagnostics } = await project(
      { ...CONFIG, palette: "moss", brand: { logo: "assets/logo.svg" } },
      { "assets/logo.svg": LOGO },
    );
    expect(diagnostics.filter((d) => d.code.startsWith("HM206"))).toEqual([]);
    expect(loaded?.logo).toBe(LOGO);
    expect(loaded?.config.spec?.palette).toBe("moss");
  });

  it("reports a missing logo", async () => {
    const { project: loaded, diagnostics } = await project({
      ...CONFIG,
      brand: { logo: "assets/missing.svg" },
    });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2060", severity: "error", pointer: "/brand/logo" }),
    );
    expect(loaded?.logo).toBeUndefined();
  });

  it("reports a file that is not an SVG, or one too large to inline", async () => {
    const notSvg = await project(
      { ...CONFIG, brand: { logo: "assets/logo.svg" } },
      { "assets/logo.svg": "<html><body>logo</body></html>" },
    );
    expect(notSvg.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2061", message: expect.stringContaining("not an SVG") }),
    );
    const large = await project(
      { ...CONFIG, brand: { logo: "assets/logo.svg" } },
      {
        "assets/logo.svg": `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(70_000)}--></svg>`,
      },
    );
    expect(large.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2061", message: expect.stringContaining("64 KiB") }),
    );
  });

  it("must be an SVG path inside the project", () => {
    for (const logo of ["logo.png", "../logo.svg", "/tmp/logo.svg"])
      expect(projectConfigSchema.safeParse({ ...CONFIG, brand: { logo } }).success, logo).toBe(
        false,
      );
  });
});
