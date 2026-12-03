import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { nodeMcpHost } from "../../src/node/mcp.js";
import { describeMetric } from "../../src/query/index.js";

const MARK = "only-outside-the-project";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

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
  const json = JSON.parse(stdout) as { diagnostics?: { code: string }[] };
  const codes = (json.diagnostics ?? []).map((d) => d.code);
  return { code, codes, leaked: stdout.includes(MARK) };
}

async function holds(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(
    () => [],
  )) {
    if (!entry.isFile()) continue;
    const text = await readFile(path.join(entry.parentPath, entry.name), "utf8").catch(() => "");
    if (text.includes(MARK)) return true;
  }
  return false;
}

interface Fixture {
  dir: string;
  root: string;
  outside: string;
  column: string;
}

async function fixture(): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-links-"));
  dirs.push(dir);
  expect((await cli(["init", "shop", "--name", "Shop", "--json"], dir)).code).toBe(0);
  const root = path.join(dir, "shop");
  const outside = path.join(dir, "outside");
  await cp(path.join(root, "data"), outside, { recursive: true });
  const [header = "", ...rows] = (await readFile(path.join(outside, "orders.csv"), "utf8"))
    .trim()
    .split("\n");
  const first = rows[0]?.split(",") ?? [];
  const at = first.findIndex((v) => v !== "" && Number.isNaN(Number(v)) && !/^\d{4}-/.test(v));
  const marked = rows.map((row) => {
    const cells = row.split(",");
    cells[at] = MARK;
    return cells.join(",");
  });
  await writeFile(path.join(outside, "orders.csv"), `${[header, ...marked].join("\n")}\n`);
  return { dir, root, outside, column: header.split(",")[at] ?? "" };
}

async function refusesEverywhere(f: Fixture, code = "HM2074"): Promise<void> {
  const check = await cli(["check", "--json"], f.root);
  expect([check.code, check.codes]).toEqual([2, [code]]);
  const dist = path.join(f.dir, "dist");
  const build = await cli(["build", "--json", "--out", dist], f.root);
  expect(build.code).toBe(2);
  expect(build.codes).toContain(code);
  expect(await holds(dist)).toBe(false);
  const host = nodeMcpHost(f.root, {});
  await expect(host.session((s) => s.values("orders", [f.column], 5))).rejects.toMatchObject({
    code,
  });
  const described = await host.session(async (s) =>
    s.project === undefined ? undefined : describeMetric(s.project, "revenue", s.values),
  );
  expect(described?.description).toBeUndefined();
  expect(described?.diagnostics.map((d) => d.code)).toEqual([code]);
  for (const argv of [
    ["data", "describe", "orders", "--json"],
    ["data", "query", "SELECT * FROM orders LIMIT 3", "--json"],
    ["query", "revenue", "--json"],
  ]) {
    const result = await cli(argv, f.root);
    expect(result.code, argv.join(" ")).not.toBe(0);
    expect(result.codes, argv.join(" ")).toContain(code);
    expect(result.leaked, argv.join(" ")).toBe(false);
  }
}

async function readsInside(f: Fixture, root = f.root): Promise<void> {
  expect((await cli(["check", "--json"], root)).code).toBe(0);
  expect((await cli(["build", "--json", "--out", path.join(f.dir, "dist")], root)).code).toBe(0);
  expect((await cli(["data", "describe", "orders", "--json"], root)).code).toBe(0);
}

const data = (f: Fixture, file = "orders.csv") => path.join(f.root, "data", file);

async function readGlob(f: Fixture): Promise<void> {
  const config = path.join(f.root, "hatchmark.yaml");
  const text = await readFile(config, "utf8");
  expect(text).toContain("path: data/orders.csv");
  await writeFile(config, text.replace("path: data/orders.csv", "path: data/orders*.csv"));
}

describe.skipIf(!(await linksWork()))("source paths through links", { timeout: 120_000 }, () => {
  it("refuses a file link to an absolute path outside the project", async () => {
    const f = await fixture();
    await rm(data(f));
    await symlink(path.join(f.outside, "orders.csv"), data(f));
    await refusesEverywhere(f);
  });

  it("refuses a relative file link that climbs out of the project", async () => {
    const f = await fixture();
    await rm(data(f));
    await symlink("../../outside/orders.csv", data(f));
    await refusesEverywhere(f);
  });

  it("refuses a data folder that links outside the project", async () => {
    const f = await fixture();
    await rm(path.join(f.root, "data"), { recursive: true });
    await symlink(f.outside, path.join(f.root, "data"));
    await refusesEverywhere(f);
  });

  it("refuses a chain of links that ends outside the project", async () => {
    const f = await fixture();
    await rm(data(f));
    await symlink(path.join(f.outside, "orders.csv"), data(f, "mid.csv"));
    await symlink("mid.csv", data(f));
    await refusesEverywhere(f);
  });

  it("refuses a chain through a linked folder inside the project", async () => {
    const f = await fixture();
    await rm(data(f));
    await mkdir(path.join(f.root, "links"));
    await symlink(f.outside, path.join(f.root, "links/out"));
    await symlink("../links/out/orders.csv", data(f));
    await refusesEverywhere(f);
  });

  it("refuses a glob source whose matching file links outside the project", async () => {
    const f = await fixture();
    await rm(data(f));
    await symlink(path.join(f.outside, "orders.csv"), data(f));
    await readGlob(f);
    await refusesEverywhere(f, "HM2016");
  });

  it("refuses a glob source in a data folder that links outside the project", async () => {
    const f = await fixture();
    await rm(path.join(f.root, "data"), { recursive: true });
    await symlink(f.outside, path.join(f.root, "data"));
    await readGlob(f);
    await refusesEverywhere(f, "HM2016");
  });

  it("refuses a test's data file that links outside the project", async () => {
    const f = await fixture();
    await mkdir(path.join(f.root, "tests"));
    await symlink(path.join(f.outside, "orders.csv"), path.join(f.root, "tests/fixture.csv"));
    await appendFile(
      path.join(f.root, "metrics/revenue.yaml"),
      "tests:\n  - window: [2020-01-01, 2030-12-31]\n    data: { orders: tests/fixture.csv }\n    expect: 1\n",
    );
    const result = await cli(["test", "--json"], f.root);
    expect(result.code).not.toBe(0);
    expect(result.codes).toEqual(["HM2074"]);
    expect(result.leaked).toBe(false);
  });

  it("keeps reading through a file link that stays inside the project", async () => {
    const f = await fixture();
    await rename(data(f), data(f, "real.csv"));
    await symlink("real.csv", data(f));
    await readsInside(f);
  });

  it("keeps reading through a folder link that stays inside the project", async () => {
    const f = await fixture();
    await rename(path.join(f.root, "data"), path.join(f.root, "store"));
    await symlink("store", path.join(f.root, "data"));
    await readsInside(f);
  });

  it("accepts a project reached through a linked folder, with absolute links through it", async () => {
    const f = await fixture();
    const alias = path.join(f.dir, "alias");
    await symlink(f.root, alias);
    await rename(data(f), data(f, "real.csv"));
    await symlink(path.join(alias, "data", "real.csv"), data(f));
    await readsInside(f, alias);
  });
});
