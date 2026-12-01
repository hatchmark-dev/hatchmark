import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SALES } from "../../gallery/fixtures.js";
import { type BuildDeps, build } from "../../src/cli/commands/build.js";
import type { CommandContext } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";
import { nodeProjectHost } from "../../src/node/index.js";
import { loadProject } from "../../src/spec/index.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

const ctx = (root: string): CommandContext => ({
  io,
  root,
  mode: "json",
  color: false,
  quiet: false,
});

const deps: BuildDeps = {
  createExecutor: async () => ({
    execute: async () => ({ columns: [], rows: [] }),
    horizon: async () => ({ latest: "2026-10-31", date: true, naive: false }),
    close: async () => {},
  }),
  runDashboard: async (_project, name) => ({
    data: { ...structuredClone(SALES), name },
    diagnostics: [],
  }),
};

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>rect{fill:#171717}@media (prefers-color-scheme:dark){rect{fill:#ededed}}</style><rect width="32" height="32" rx="6"/></svg>';
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 180,
  0, 0, 0, 180, 8, 6, 0, 0, 0,
]);
const ICO = Uint8Array.from([0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0]);

async function project(files: Record<string, string | Uint8Array> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-favicon-"));
  dirs.push(dir);
  expect(await run(["init", "shop", "--cwd", dir], io)).toBe(0);
  const root = path.join(dir, "shop");
  for (const [name, content] of Object.entries(files))
    await writeFile(path.join(root, name), content);
  return root;
}

const diagnostics = async (root: string) => (await loadProject(nodeProjectHost(root))).diagnostics;

describe("favicons", () => {
  it("leaves pages without icon links when the project has no icon file", async () => {
    const root = await project();
    expect(await diagnostics(root)).toEqual([]);
    expect((await build(ctx(root), {}, deps)).exitCode).toBe(0);
    const html = await readFile(path.join(root, "dist/sales/index.html"), "utf8");
    expect(html).not.toMatch(/rel="(?:icon|apple-touch-icon)"/);
  });

  it("copies every icon file under a hashed name and links it from every page", async () => {
    const root = await project({
      "favicon.svg": SVG,
      "favicon.png": PNG,
      "favicon.ico": ICO,
      "apple-touch-icon.png": PNG,
    });
    expect(await diagnostics(root)).toEqual([]);
    const result = await build(ctx(root), {}, deps);
    expect(result.exitCode).toBe(0);
    const html = await readFile(path.join(root, "dist/sales/index.html"), "utf8");
    const links = [...html.matchAll(/<link rel="(icon|apple-touch-icon)"[^>]*href="([^"]+)">/g)];
    expect(links.map((m) => m[0].replace(/\.[0-9a-f]{10}\./, ".#."))).toEqual([
      '<link rel="icon" sizes="32x32" href="../_hatchmark/favicon.#.ico">',
      '<link rel="icon" type="image/png" href="../_hatchmark/favicon.#.png">',
      '<link rel="icon" type="image/svg+xml" sizes="any" href="../_hatchmark/favicon.#.svg">',
      '<link rel="apple-touch-icon" href="../_hatchmark/apple-touch-icon.#.png">',
    ]);
    for (const [, , href] of links) {
      const file = path.join(root, "dist/sales", href as string);
      const source = path.basename(file).replace(/\.[0-9a-f]{10}\./, ".");
      expect(await readFile(file)).toEqual(await readFile(path.join(root, source)));
    }
    const manifest = await readFile(path.join(root, "dist/_hatchmark/manifest.json"), "utf8");
    expect(manifest).toMatch(/favicon\.[0-9a-f]{10}\.svg/);
  });

  it("changes the hashed name when the icon changes, so browsers fetch the new one", async () => {
    const root = await project({ "favicon.svg": SVG });
    await build(ctx(root), {}, deps);
    const before = await readFile(path.join(root, "dist/sales/index.html"), "utf8");
    await writeFile(path.join(root, "favicon.svg"), SVG.replace("#171717", "#0f5499"));
    await build(ctx(root), {}, deps);
    const after = await readFile(path.join(root, "dist/sales/index.html"), "utf8");
    const href = (html: string) => /favicon\.[0-9a-f]{10}\.svg/.exec(html)?.[0];
    expect(href(before)).toBeDefined();
    expect(href(after)).toBeDefined();
    expect(href(after)).not.toBe(href(before));
  });

  it.each([
    ["favicon.svg", "<svg><rect/></svg>", "does not have an <svg> root"],
    ["favicon.svg", '<svg xmlns="http://www.w3.org/2000/svg">', "is not well-formed XML"],
    ["favicon.png", SVG, "is not a PNG image"],
    ["apple-touch-icon.png", ICO, "is not a PNG image"],
    ["favicon.ico", PNG, "is not an ICO image"],
    ["favicon.ico", ICO.slice(0, 10), "is not an ICO image"],
    [
      "favicon.png",
      new Uint8Array(256 * 1024 + 1).fill(1, 8).map((b, i) => PNG[i] ?? b),
      "is larger than 256 KiB",
    ],
  ])(
    "reports %s holding the wrong content as an error that stops the build",
    async (file, content, problem) => {
      const root = await project({ [file]: content });
      expect(await diagnostics(root)).toEqual([
        expect.objectContaining({
          code: "HM2066",
          severity: "error",
          file,
          message: expect.stringContaining(problem),
        }),
      ]);
      const result = await build(ctx(root), {}, deps);
      expect(result.exitCode).not.toBe(0);
      expect(JSON.stringify(result.json)).toContain("HM2066");
    },
  );

  it("reports an icon that links outside the project", async () => {
    const root = await project();
    const outside = path.join(path.dirname(root), "elsewhere.svg");
    await writeFile(outside, SVG);
    await symlink(outside, path.join(root, "favicon.svg"));
    expect(await diagnostics(root)).toEqual([
      expect.objectContaining({
        code: "HM2066",
        message: "favicon favicon.svg is not a file inside the project",
      }),
    ]);
  });

  it("warns about a file named like an icon that pages do not link", async () => {
    const root = await project({
      "favicon.jpg": PNG,
      "apple-touch-icon.svg": SVG,
      "favicon.svg": SVG,
    });
    expect(await diagnostics(root)).toEqual([
      expect.objectContaining({
        code: "HM2067",
        severity: "warning",
        file: "apple-touch-icon.svg",
      }),
      expect.objectContaining({ code: "HM2067", severity: "warning", file: "favicon.jpg" }),
    ]);
    expect((await build(ctx(root), {}, deps)).exitCode).toBe(0);
  });
});
