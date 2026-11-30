import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncProject } from "../../src/serve/workspace.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tree(dir: string, at = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(path.join(dir, at), { withFileTypes: true })) {
    const rel = path.posix.join(at, e.name);
    if (e.isDirectory()) out.push(...(await tree(dir, rel)));
    else out.push(rel);
  }
  return out.sort();
}

async function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}

describe("copying the project for a build", () => {
  it("copies the project, skipping state, version control, dependencies, build output and the env file", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "hatchmark-sync-"));
    dirs.push(base);
    const project = path.join(base, "project");
    const copy = path.join(base, "copy");
    await write(project, {
      "hatchmark.yaml": "name: Shop",
      "dashboards/sales.yaml": "title: Sales",
      "data/orders.csv": "id\n1",
      ".hatchmark/cache/v1/q/a.parquet": "cache",
      ".git/HEAD": "ref",
      "node_modules/x/index.js": "",
      "hatchmark.env": "SHOP_DATABASE_URL=secret",
      "hatchmark.env.example": "SHOP_DATABASE_URL=replace-me",
      "dist/_hatchmark/manifest.json": "{}",
      "dist/sales/index.html": "",
    });
    await syncProject(project, copy);
    expect(await tree(copy)).toEqual([
      "dashboards/sales.yaml",
      "data/orders.csv",
      "hatchmark.env.example",
      "hatchmark.yaml",
    ]);
  });

  it("skips the env file in any case and removes a copy an older version made", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "hatchmark-sync-"));
    dirs.push(base);
    const project = path.join(base, "project");
    const copy = path.join(base, "copy");
    await write(project, {
      "hatchmark.yaml": "name: Shop",
      "HATCHMARK.ENV": "SHOP_DATABASE_URL=secret",
    });
    await write(copy, { "HATCHMARK.ENV": "SHOP_DATABASE_URL=secret" });
    await syncProject(project, copy);
    expect(await tree(copy)).toEqual(["hatchmark.yaml"]);
  });

  it("follows edits, additions and deletions, and keeps the copy's own build cache", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "hatchmark-sync-"));
    dirs.push(base);
    const project = path.join(base, "project");
    const copy = path.join(base, "copy");
    await write(project, {
      "hatchmark.yaml": "name: Shop",
      "dashboards/a.yaml": "a",
      "data/x.csv": "1",
    });
    await syncProject(project, copy);
    await write(copy, { ".hatchmark/cache/entry": "kept" });
    await write(project, { "dashboards/b.yaml": "b", "data/x.csv": "22" });
    await rm(path.join(project, "dashboards/a.yaml"));
    const later = new Date(Date.now() + 5000);
    await utimes(path.join(project, "data/x.csv"), later, later);
    await syncProject(project, copy);
    expect(await tree(copy)).toEqual([
      ".hatchmark/cache/entry",
      "dashboards/b.yaml",
      "data/x.csv",
      "hatchmark.yaml",
    ]);
    expect(await readFile(path.join(copy, "data/x.csv"), "utf8")).toBe("22");
    expect(
      Math.abs((await stat(path.join(copy, "data/x.csv"))).mtimeMs - later.getTime()),
    ).toBeLessThan(1);
  });

  it("follows an edit that keeps the size and the modification time", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "hatchmark-sync-"));
    dirs.push(base);
    const project = path.join(base, "project");
    const copy = path.join(base, "copy");
    await write(project, { "data.csv": "sales\n10\n" });
    await syncProject(project, copy);
    const before = await stat(path.join(project, "data.csv"));
    await write(project, { "data.csv": "sales\n20\n" });
    await utimes(path.join(project, "data.csv"), before.atime, before.mtime);
    await syncProject(project, copy);
    expect(await readFile(path.join(copy, "data.csv"), "utf8")).toBe("sales\n20\n");
  });
});
