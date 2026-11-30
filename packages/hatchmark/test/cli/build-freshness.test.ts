import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { build } from "../../src/cli/commands/build.js";
import type { CommandContext } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

async function project(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-build-freshness-"));
  dirs.push(dir);
  expect(await run(["init", "shop", "--cwd", dir], io)).toBe(0);
  return path.join(dir, "shop");
}

const ctx = (root: string): CommandContext => ({
  io,
  root,
  mode: "json",
  color: false,
  quiet: false,
});

async function retitle(root: string, title: string) {
  const spec = path.join(root, "dashboards/sales.yaml");
  await writeFile(spec, (await readFile(spec, "utf8")).replace(/^title: .*$/m, `title: ${title}`));
}

const page = (root: string) => readFile(path.join(root, "dist/sales/index.html"), "utf8");

async function tree(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(String).sort();
}

describe("build output", { timeout: 30_000 }, () => {
  it("has no update time, banner or status file", async () => {
    const root = await project();
    expect((await build(ctx(root), {})).exitCode).toBe(0);
    const html = await page(root);
    expect(html).not.toContain("data-hm-updated");
    expect(html).not.toContain("data-hm-fresh");
    expect(html).not.toContain(".hm-fresh{");
    expect(html).not.toContain("hatchmark-freshness");
    await expect(readFile(path.join(root, "dist/_hatchmark/status.json"))).rejects.toThrow();
  });

  it("gives serve's pages an update time, a banner and a generation that follows their content", async () => {
    const root = await project();
    const first = await build(ctx(root), { freshness: true });
    const id = (first.json as { build: string }).build;
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    const html = await page(root);
    expect(html).toContain('<span data-hm-updated data-hm-locale="en-US" hidden></span>');
    expect(html).toContain(`data-hm-fresh="../_hatchmark/status.json" data-hm-build="${id}"`);
    expect(html).toMatch(
      /<script defer src="\.\.\/_hatchmark\/hatchmark-freshness\.[0-9a-f]{10}\.js"><\/script>/,
    );
    const again = await build(ctx(root), { freshness: true });
    expect((again.json as { build: string }).build).toBe(id);
    expect(await page(root)).toBe(html);
    await retitle(root, "Sales by region");
    const changed = await build(ctx(root), { freshness: true });
    expect((changed.json as { build: string }).build).not.toBe(id);
  });

  it("changes nothing in the output when a file cannot be written", async () => {
    const root = await project();
    expect((await build(ctx(root), {})).exitCode).toBe(0);
    const before = await page(root);
    const files = await tree(path.join(root, "dist"));
    await retitle(root, "Sales by region");
    await chmod(path.join(root, "dist/sales"), 0o555);
    try {
      const result = await build(ctx(root), {});
      expect(result.exitCode).toBe(3);
      expect(JSON.stringify(result.json)).toContain("none of its files changed");
    } finally {
      await chmod(path.join(root, "dist/sales"), 0o755);
    }
    expect(await page(root)).toBe(before);
    expect(await tree(path.join(root, "dist"))).toEqual(files);
  });
  it.runIf(process.platform === "darwin")(
    "takes over files a build moved into place before a later move failed",
    async () => {
      const root = await project();
      expect((await build(ctx(root), {})).exitCode).toBe(0);
      await copyFile(
        path.join(root, "dashboards/sales.yaml"),
        path.join(root, "dashboards/aaa.yaml"),
      );
      await retitle(root, "Sales by region");
      const locked = path.join(root, "dist/sales/index.html");
      execFileSync("chflags", ["uchg", locked]);
      try {
        const failed = await build(ctx(root), {});
        expect(failed.exitCode).toBe(3);
        expect(JSON.stringify(failed.json)).toContain("mixes this build and the previous one");
      } finally {
        execFileSync("chflags", ["nouchg", locked]);
      }
      const retried = await build(ctx(root), {});
      expect(retried.exitCode).toBe(0);
      expect(await page(root)).toContain("Sales by region");
      const manifest = JSON.parse(
        await readFile(path.join(root, "dist/_hatchmark/manifest.json"), "utf8"),
      );
      expect(manifest.files).toContain("aaa/index.html");
      expect(manifest.files).toContain("index.html");
    },
  );
});
