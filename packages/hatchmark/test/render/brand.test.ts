import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SALES } from "../../gallery/variants.js";
import { nodeProjectHost, projectPath } from "../../src/node/index.js";
import {
  colorValue,
  DEFAULT_THEME,
  renderDashboardPage,
  themeFor,
} from "../../src/render/index.js";
import palettes from "../../src/render/themes/palettes.json" with { type: "json" };
import {
  loadProject,
  normalizePath,
  PALETTE_NAMES,
  projectConfigSchema,
} from "../../src/spec/index.js";
import { parseDiagnostics } from "../../src/spec/project.js";
import { svgProblem } from "../../src/spec/svg.js";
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
  return { root, ...(await loadProject(nodeProjectHost(root))) };
}

describe("palette", () => {
  it("names every palette in the tokens file, after bluebell", () => {
    expect(PALETTE_NAMES).toEqual(["bluebell", ...Object.keys(palettes.palettes)]);
  });

  it("is optional and accepts only the curated names", () => {
    expect(projectConfigSchema.safeParse(CONFIG).success).toBe(true);
    for (const palette of PALETTE_NAMES)
      expect(projectConfigSchema.safeParse({ ...CONFIG, palette }).success, palette).toBe(true);
    expect(projectConfigSchema.safeParse({ ...CONFIG, palette: "#4f3fd6" }).success).toBe(false);
  });

  it("reads default as bluebell, with no diagnostic", async () => {
    const parsed = projectConfigSchema.safeParse({ ...CONFIG, palette: "default" });
    expect(parsed.success && parsed.data.palette).toBe("bluebell");
    const { project: loaded } = await project({ ...CONFIG, palette: "default" });
    expect(loaded && parseDiagnostics(loaded)).toEqual([]);
    expect(loaded?.config.spec?.palette).toBe("bluebell");
  });

  it("lists only the palette names, not the alias, for an unknown palette", async () => {
    const { project: loaded } = await project({ ...CONFIG, palette: "unknown" });
    expect(loaded && parseDiagnostics(loaded)).toEqual([
      expect.objectContaining({ code: "HM3004", expected: [...PALETTE_NAMES] }),
    ]);
  });

  it("swaps series, groups, map classes and the accent, and keeps every other token", () => {
    const theme = themeFor("west-coast", "iris");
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
    expect(themeFor("west-coast", "bluebell")).toBe(DEFAULT_THEME);
  });

  it("paints the page with the palette and leaves no Hatchmark mark in the footer", () => {
    const html = renderDashboardPage(SALES, {
      assets: ASSETS,
      theme: themeFor("west-coast", "berry"),
    });
    expect(html).toContain(`--hm-c1:${palettes.palettes.berry.data.light.categorical[0]}`);
    expect(html).toContain(`--hm-accent:${palettes.palettes.berry.color.light.accent}`);
    for (const page of [html, renderDashboardPage(SALES, { assets: ASSETS })]) {
      expect(page).not.toMatch(/<footer class="hm-footer">.*Hatchmark/);
    }
  });
});

describe("brand logo", () => {
  it("replaces the header square on dashboards as an image", () => {
    const html = renderDashboardPage(SALES, { assets: ASSETS, logo: LOGO });
    expect(html).toContain(
      `<img class="hm-logo" src="data:image/svg+xml,${encodeURIComponent(LOGO)}" alt="">`,
    );
    expect(html).not.toContain('<span class="hm-logo"');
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
      { ...CONFIG, palette: "fern", brand: { logo: "assets/logo.svg" } },
      { "assets/logo.svg": LOGO },
    );
    expect(diagnostics.filter((d) => d.code.startsWith("HM206"))).toEqual([]);
    expect(loaded?.logo).toBe(LOGO);
    expect(loaded?.config.spec?.palette).toBe("fern");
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
      expect.objectContaining({ code: "HM2061", message: expect.stringContaining("<svg> root") }),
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

  it("reports a truncated SVG", async () => {
    const { project: loaded, diagnostics } = await project(
      { ...CONFIG, brand: { logo: "assets/logo.svg" } },
      { "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"><rect width="24"/>' },
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2061", message: expect.stringContaining("well-formed") }),
    );
    expect(loaded?.logo).toBeUndefined();
  });

  it("reads only regular files inside the project", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "hatchmark-outside-"));
    dirs.push(outside);
    await writeFile(path.join(outside, "logo.svg"), LOGO);
    const config = { ...CONFIG, brand: { logo: "assets/logo.svg" } };
    const cases = [
      async (root: string) => {
        await mkdir(path.join(root, "assets"), { recursive: true });
        await symlink(path.join(outside, "logo.svg"), path.join(root, "assets/logo.svg"));
      },
      async (root: string) => {
        await symlink(outside, path.join(root, "assets"));
      },
      async (root: string) => {
        await mkdir(path.join(root, "assets/logo.svg"), { recursive: true });
      },
    ];
    for (const [i, prepare] of cases.entries()) {
      const { root } = await project(config);
      await prepare(root);
      const { project: loaded, diagnostics } = await loadProject(nodeProjectHost(root));
      expect(diagnostics, String(i)).toContainEqual(
        expect.objectContaining({ code: "HM2060", pointer: "/brand/logo" }),
      );
      expect(loaded?.logo, String(i)).toBeUndefined();
    }
  });

  it("follows links that stay inside the project", async () => {
    const { root } = await project(
      { ...CONFIG, brand: { logo: "assets/logo.svg" } },
      {
        "art/logo.svg": LOGO,
      },
    );
    await mkdir(path.join(root, "assets"));
    await symlink(path.join(root, "art/logo.svg"), path.join(root, "assets/logo.svg"));
    const { project: loaded } = await loadProject(nodeProjectHost(root));
    expect(loaded?.logo).toBe(LOGO);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a named pipe without waiting for a writer",
    async () => {
      const { root } = await project({ ...CONFIG, brand: { logo: "assets/logo.svg" } });
      await mkdir(path.join(root, "assets"));
      execFileSync("mkfifo", [path.join(root, "assets/logo.svg")]);
      const { project: loaded, diagnostics } = await loadProject(nodeProjectHost(root));
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ code: "HM2060", pointer: "/brand/logo" }),
      );
      expect(loaded?.logo).toBeUndefined();
    },
  );

  it("puts the logo under the project root on POSIX and Windows, as the loader reads it", () => {
    for (const [paths, root] of [
      [path.posix, "/work/project"],
      [path.win32, "C:\\work\\project"],
    ] as const) {
      for (const logo of [
        "assets/logo.svg",
        "assets\\logo.svg",
        "C:logo.svg",
        "D:logo.svg",
        "./a/C:b.svg",
      ]) {
        const file = projectPath(root, normalizePath(logo), paths);
        expect(file.startsWith(root + paths.sep), `${paths.sep} ${logo}`).toBe(true);
        expect(file).toBe(paths.join(root, ...normalizePath(logo).split("/")));
      }
    }
    expect(projectPath("C:\\work\\project", "C:logo.svg", path.win32)).not.toBe(
      path.win32.resolve("C:\\work\\project", "C:logo.svg"),
    );
  });

  it("must be an SVG path inside the project", () => {
    for (const logo of ["logo.png", "../logo.svg", "/tmp/logo.svg"])
      expect(projectConfigSchema.safeParse({ ...CONFIG, brand: { logo } }).success, logo).toBe(
        false,
      );
  });
});

describe("svgProblem", () => {
  const ns = 'xmlns="http://www.w3.org/2000/svg"';
  it.each([
    '<?xml version="1.0"?>\n<!-- logo --><svg ' + ns + "><title>A &amp; B</title></svg>",
    '<!DOCTYPE svg [<!ENTITY a "b">]><svg ' + ns + "><style><![CDATA[a<b]]></style></svg>",
    "<s:svg xmlns:s='http://www.w3.org/2000/svg'/>",
    "\uFEFF<svg " + ns + "></svg>\n",
    "<svg " +
      ns +
      ' xmlns:m="urn:example"><metadata><m:étiquette>Example</m:étiquette></metadata></svg>',
  ])("accepts %s", (source) => {
    expect(svgProblem(source)).toBeUndefined();
  });

  const malformed = "is not well-formed XML";
  const notSvg = "does not have an <svg> root element in the SVG namespace";
  it.each([
    ["<svg " + ns + "><rect>", malformed],
    ["<!-- only a comment -->", malformed],
    ["", malformed],
    ["<svg " + ns + "><g></svg></g>", malformed],
    ["<svg " + ns + "></svg><svg " + ns + "></svg>", malformed],
    ["<svg " + ns + "><text>a & b</text></svg>", malformed],
    ["<svg " + ns + ' width="1></svg>', malformed],
    ["<svg " + ns + ' width="1" width="2"></svg>', malformed],
    ["<svg " + ns + "><m:x/></svg>", malformed],
    ['<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/hosts">]><svg ' + ns + ">&x;</svg>", malformed],
    ['<svg xmlns="urn:example"></svg>', notSvg],
    ["<svg></svg>", notSvg],
    ["<html><body>logo</body></html>", notSvg],
  ])("rejects %s", (source, problem) => {
    expect(svgProblem(source)).toBe(problem);
  });
});
