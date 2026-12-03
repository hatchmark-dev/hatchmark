import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { nodeMcpHost } from "../../src/node/mcp.js";

const MARK = /314,?159/;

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
  return { code, codes: (json.diagnostics ?? []).map((d) => d.code), leaked: MARK.test(stdout) };
}

async function answer(root: string) {
  const text = JSON.stringify(
    await nodeMcpHost(root, {}).session((s) => s.answer({ metrics: ["ledger"] })),
  );
  const { diagnostics = [] } = JSON.parse(text) as { diagnostics?: { code: string }[] };
  return { codes: diagnostics.map((d) => d.code), leaked: MARK.test(text) };
}

async function project(source: string | undefined, read: (root: string) => string) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "hatchmark-sql-links-")));
  dirs.push(dir);
  expect((await cli(["init", "shop", "--name", "Shop", "--json"], dir)).code).toBe(0);
  const root = path.join(dir, "shop");
  await mkdir(path.join(dir, "outside"));
  await writeFile(path.join(dir, "outside", "ledger.csv"), "ordered_at,v\n2026-01-15,314159\n");
  await symlink(path.join(dir, "outside", "ledger.csv"), path.join(root, "data", "ledger.csv"));
  const config = path.join(root, "hatchmark.yaml");
  const text = await readFile(config, "utf8");
  expect(text).toContain("sources:\n");
  const ledger =
    source === undefined ? "" : `  ledger:\n    type: csv\n    path: ${JSON.stringify(source)}\n`;
  await writeFile(config, text.replace("sources:\n", `sources:\n${ledger}`));
  const sql = `count(*) * 0 + (SELECT max(v) FROM read_csv('${read(root)}'))`;
  await writeFile(
    path.join(root, "metrics", "ledger.yaml"),
    [
      "label: Ledger",
      "type: sql",
      "table: orders",
      `sql: ${JSON.stringify(sql)}`,
      "additive: false",
      "time: ordered_at",
      "format:",
      "  type: number",
      "better: up",
      "",
    ].join("\n"),
  );
  return root;
}

const relative = () => "data/ledger.csv";
const absolute = (root: string) => path.join(root, "data", "ledger.csv");

describe.skipIf(!(await linksWork()))(
  "a sql metric on a clean source reading a linked file",
  { timeout: 120_000 },
  () => {
    it.each([
      ["configured as another source, by relative path", "data/ledger.csv", relative, "HM2074"],
      ["configured as another source, by absolute path", "data/ledger.csv", absolute, "HM2074"],
      ["matched by another source's glob", "data/ledger*.csv", absolute, "HM2016"],
    ] as const)("refuses the file %s", async (_, source, read, code) => {
      const root = await project(source, read);
      const home = process.cwd();
      process.chdir(root);
      try {
        const check = await cli(["check", "--json"], root);
        expect([check.code, check.codes, check.leaked]).toEqual([2, [code], false]);
        const query = await cli(["query", "ledger", "--json"], root);
        expect(query.code).not.toBe(0);
        expect([query.codes, query.leaked]).toEqual([[code], false]);
        expect(await answer(root)).toEqual({ codes: [code], leaked: false });
      } finally {
        process.chdir(home);
      }
    });

    it("refuses a linked file that no source names through the read allow-list", async () => {
      const root = await project(undefined, absolute);
      const check = await cli(["check", "--json"], root);
      expect([check.code, check.leaked]).toEqual([0, false]);
      const query = await cli(["query", "ledger", "--json"], root);
      expect(query.code).not.toBe(0);
      expect([query.codes, query.leaked]).toEqual([["HM2015"], false]);
      expect(await answer(root)).toEqual({ codes: ["HM2015"], leaked: false });
    });
  },
);
