import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SALES } from "../../gallery/fixtures.js";
import { type BuildDeps, build } from "../../src/cli/commands/build.js";
import type { CommandContext } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";
import { nodeProjectHost } from "../../src/node/index.js";
import { syncProject } from "../../src/serve/workspace.js";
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

const BRAND = path.resolve(import.meta.dirname, "../../../../assets/brand");
const SVG = await readFile(path.join(BRAND, "favicon.svg"), "utf8");
const PNG = new Uint8Array(await readFile(path.join(BRAND, "apple-touch-icon-180.png")));
const ICO = new Uint8Array(await readFile(path.join(BRAND, "favicon.ico")));
const PNG_HEAD = PNG.slice(0, 33);
function dibIco(header: number[], pixels: number): Uint8Array {
  const dib = new Uint8Array(40 + pixels);
  const view = new DataView(dib.buffer);
  for (const [at, value] of header.entries()) view.setUint32(at * 4, value, true);
  const ico = new Uint8Array(22 + dib.length);
  const head = new DataView(ico.buffer);
  head.setUint16(2, 1, true);
  head.setUint16(4, 1, true);
  ico[6] = 1;
  ico[7] = 1;
  head.setUint32(14, dib.length, true);
  head.setUint32(18, 22, true);
  ico.set(dib, 22);
  return ico;
}
const DIB_HEADER = [40, 1, 2, 1 | (32 << 16), 0, 0, 0, 0, 0, 0];
const BMP_ICO = dibIco(DIB_HEADER, 8);
const DIB_STUB = BMP_ICO.slice(0, 30);
new DataView(DIB_STUB.buffer).setUint32(14, 8, true);
const pngWithEnd = (end: number[]) => {
  const out = new Uint8Array(PNG.length + end.length);
  out.set(PNG.subarray(0, PNG.length - 12));
  new DataView(out.buffer).setUint32(PNG.length - 12, end.length);
  out.set([0x49, 0x45, 0x4e, 0x44, ...end, 0, 0, 0, 0], PNG.length - 8);
  return out;
};
const ICO_EMPTY = Uint8Array.from([
  0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
]);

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
    ["favicon.svg", SVG.replace("<path", "<script></script><path"), "contains <script>"],
    ["favicon.svg", SVG.replace("<path", '<path onclick="x()"'), "the onclick attribute"],
    ["favicon.svg", SVG.replace("<path", "<foreignObject/><path"), "contains <foreignObject>"],
    [
      "favicon.svg",
      SVG.replace(
        "<path",
        '<a xmlns:x="http://www.w3.org/1999/xlink" x:href=" java\nscript:x()"/><path',
      ),
      "a javascript: link",
    ],
    ["favicon.png", SVG, "is not a complete PNG image"],
    ["favicon.png", PNG.slice(0, 8), "is not a complete PNG image"],
    ["favicon.png", PNG_HEAD, "is not a complete PNG image"],
    ["favicon.png", PNG.slice(0, PNG.length - 4), "is not a complete PNG image"],
    ["apple-touch-icon.png", ICO, "is not a complete PNG image"],
    ["favicon.ico", PNG, "is not a complete ICO image"],
    ["favicon.ico", ICO_EMPTY, "is not a complete ICO image"],
    ["favicon.ico", DIB_STUB, "is not a complete ICO image"],
    ["favicon.ico", dibIco(DIB_HEADER, 0), "is not a complete ICO image"],
    ["favicon.png", pngWithEnd([1, 2, 3]), "is not a complete PNG image"],
    ["favicon.ico", ICO.slice(0, ICO.length - 1), "is not a complete ICO image"],
    [
      "favicon.svg",
      SVG.replace("</svg>", `<!--${"x".repeat(256 * 1024)}--></svg>`),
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

  it("accepts an ICO holding a bitmap image", async () => {
    expect(await diagnostics(await project({ "favicon.ico": BMP_ICO }))).toEqual([]);
    expect(await diagnostics(await project({ "favicon.png": pngWithEnd([]) }))).toEqual([]);
  });

  it("keeps a link to a missing icon in serve's copy, so its build reports it", async () => {
    const root = await project();
    await symlink(path.join(root, "exports/favicon.svg"), path.join(root, "favicon.svg"));
    expect(await diagnostics(root)).toEqual([expect.objectContaining({ code: "HM2066" })]);
    const copy = path.join(path.dirname(root), "copy");
    await syncProject(root, copy);
    expect(await diagnostics(copy)).toEqual([expect.objectContaining({ code: "HM2066" })]);
    expect((await build(ctx(copy), {}, deps)).exitCode).not.toBe(0);
  });

  it("keeps a link outside the project as a link in serve's copy, so its build reports it", async () => {
    const root = await project();
    const outside = path.join(path.dirname(root), "elsewhere.svg");
    await writeFile(outside, SVG);
    await symlink(outside, path.join(root, "favicon.svg"));
    const copy = path.join(path.dirname(root), "copy");
    await syncProject(root, copy);
    await syncProject(root, copy);
    expect(await diagnostics(copy)).toEqual([
      expect.objectContaining({
        code: "HM2066",
        message: "favicon favicon.svg is not a file inside the project",
      }),
    ]);
  });

  it("copies a link to an icon inside the project into serve's copy", async () => {
    const root = await project({ "brand.svg": SVG });
    await symlink(path.join(root, "brand.svg"), path.join(root, "favicon.svg"));
    const copy = path.join(path.dirname(root), "copy");
    await syncProject(root, copy);
    expect(await diagnostics(copy)).toEqual([]);
    expect((await build(ctx(copy), {}, deps)).exitCode).toBe(0);
    expect(await readFile(path.join(copy, "dist/sales/index.html"), "utf8")).toMatch(
      /favicon\.[0-9a-f]{10}\.svg/,
    );
  });

  it("uses only the exact lower-case names, whatever the file system's case rules", async () => {
    const root = await project({ "Favicon.svg": SVG });
    expect(await diagnostics(root)).toEqual([
      expect.objectContaining({ code: "HM2067", severity: "warning", file: "Favicon.svg" }),
    ]);
    expect((await build(ctx(root), {}, deps)).exitCode).toBe(0);
    expect(await readFile(path.join(root, "dist/sales/index.html"), "utf8")).not.toContain(
      'rel="icon"',
    );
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
