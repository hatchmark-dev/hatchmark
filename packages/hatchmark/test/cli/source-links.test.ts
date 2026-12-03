import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-links-"));
  dirs.push(dir);
  return dir;
}

async function linksWork(): Promise<boolean> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-links-probe-"));
  try {
    await writeFile(path.join(dir, "file"), "");
    await symlink("file", path.join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function cli(argv: string[], cwd: string) {
  let stdout = "";
  const code = await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  const codes = (): string[] =>
    (JSON.parse(stdout).diagnostics as { code: string }[]).map((d) => d.code);
  return { code, codes };
}

async function sample(dir: string): Promise<string> {
  expect((await cli(["init", "shop", "--name", "Shop"], dir)).code).toBe(0);
  return path.join(dir, "shop");
}

async function refused(root: string): Promise<void> {
  const check = await cli(["check", "--json"], root);
  expect(check.code).toBe(2);
  expect(check.codes()).toEqual(["HM2074"]);
  const build = await cli(["build", "--json", "--out", "dist"], root);
  expect(build.code).toBe(2);
  expect(build.codes()).toContain("HM2074");
}

async function accepted(root: string): Promise<void> {
  expect((await cli(["check", "--json"], root)).code).toBe(0);
  expect((await cli(["build", "--json", "--out", "dist"], root)).code).toBe(0);
}

describe.skipIf(!(await linksWork()))("source paths through links", { timeout: 60_000 }, () => {
  it("refuses a data file that links outside the project", async () => {
    const dir = await tempDir();
    const root = await sample(dir);
    await rename(path.join(root, "data/orders.csv"), path.join(dir, "orders.csv"));
    await symlink(path.join(dir, "orders.csv"), path.join(root, "data/orders.csv"));
    await refused(root);
  });

  it("refuses a relative link that climbs out of the project", async () => {
    const dir = await tempDir();
    const root = await sample(dir);
    await rename(path.join(root, "data/orders.csv"), path.join(dir, "orders.csv"));
    await symlink("../../orders.csv", path.join(root, "data/orders.csv"));
    await refused(root);
  });

  it("refuses a data folder that links outside the project", async () => {
    const dir = await tempDir();
    const root = await sample(dir);
    await rename(path.join(root, "data"), path.join(dir, "elsewhere"));
    await symlink(path.join(dir, "elsewhere"), path.join(root, "data"));
    await refused(root);
  });

  it("keeps reading through links that stay inside the project", async () => {
    const dir = await tempDir();
    const root = await sample(dir);
    await mkdir(path.join(root, "data/real"));
    await rename(path.join(root, "data/orders.csv"), path.join(root, "data/real/orders.csv"));
    await symlink("real/orders.csv", path.join(root, "data/orders.csv"));
    await accepted(root);
  });

  it("accepts a project reached through a linked folder", async () => {
    const dir = await tempDir();
    await mkdir(path.join(dir, "real"));
    await sample(path.join(dir, "real"));
    await symlink(path.join(dir, "real"), path.join(dir, "alias"));
    await accepted(path.join(dir, "alias", "shop"));
  });
});
