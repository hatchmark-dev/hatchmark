import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";

interface Diagnostic {
  code: string;
  message: string;
  severity: string;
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
  const json = JSON.parse(stdout) as { diagnostics?: Diagnostic[] };
  return { code, diagnostics: json.diagnostics ?? [] };
}

async function withSource(source: string, fn: (p: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-data-paths-"));
  try {
    expect((await cli(["init", "p"], dir)).code).toBe(0);
    const p = path.join(dir, "p");
    const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
    await writeFile(
      path.join(p, "hatchmark.yaml"),
      config.replace("sources:\n", "sources:\n  odd:\n" + source),
    );
    await fn(p);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const inProject = (p: string, ...parts: string[]) =>
  path.join(path.basename(path.dirname(p)), "p", ...parts);

const describeOdd = ["data", "describe", "odd"];
const describeOrders = ["data", "describe", "orders"];
const queryOdd = ["data", "query", "SELECT * FROM odd LIMIT 1"];

describe("data commands stop on the source paths check refuses", () => {
  it.each([
    ["a local * glob", "    type: csv\n    path: data/orders*.csv\n", "HM2016"],
    ["[ in a directory", "    type: csv\n    path: da[t]a/orders.csv\n", "HM2016"],
    ["an upper-case S3:// scheme", "    type: csv\n    path: S3://bucket/x/*.csv\n", "HM2016"],
    ["a cloud path without storage", "    type: csv\n    path: s3://bucket/x/*.csv\n", "HM3001"],
  ])("%s", async (_, source, code) => {
    await withSource(source, async (p) => {
      const checked = await cli(["check", "--json"], p);
      expect(checked.diagnostics.filter((d) => d.severity === "error").map((d) => d.code)).toEqual([
        code,
      ]);
      for (const argv of [describeOdd, describeOrders, queryOdd]) {
        const result = await cli(argv, p);
        expect(
          result.diagnostics.map((d) => d.code),
          argv.join(" "),
        ).toEqual([code]);
        expect(result.code, argv.join(" ")).toBe(checked.code);
      }
    });
  });
});

describe("data commands keep cloud storage globs", () => {
  it("does not refuse s3://…/*.csv with storage, and names the missing credential like check", async () => {
    const source =
      "    type: csv\n    path: s3://bucket/x/*.csv\n    storage:\n      key_id_env: HM_TEST_UNSET_KEY\n      secret_env: HM_TEST_UNSET_SECRET\n";
    await withSource(source, async (p) => {
      const codes = (await cli(["check", "--json"], p)).diagnostics.map((d) => d.code);
      expect(codes).not.toContain("HM2016");
      expect(codes).toContain("HM2047");
      for (const argv of [describeOdd, queryOdd]) {
        const result = await cli(argv, p);
        expect(
          result.diagnostics.map((d) => d.code),
          argv.join(" "),
        ).toEqual(["HM2047"]);
      }
      expect((await cli(describeOrders, p)).code).toBe(0);
    });
  });
});

describe("database files at an s3:// path", () => {
  it("reads a duckdb path literally inside the project, without expanding [", async () => {
    await withSource(
      "    type: duckdb\n    path: s3://bucket/x[1].duckdb\n    table: t\n",
      async (p) => {
        await mkdir(path.join(p, "s3:", "bucket"), { recursive: true });
        const instance = await DuckDBInstance.create(path.join(p, "s3:", "bucket", "x1.duckdb"));
        const connection = await instance.connect();
        await connection.run("CREATE TABLE t AS SELECT 42 AS v");
        connection.closeSync();
        instance.closeSync();
        for (const argv of [describeOdd, queryOdd]) {
          const result = await cli(argv, p);
          expect(result.code, argv.join(" ")).toBe(1);
          expect(result.diagnostics, argv.join(" ")).toMatchObject([{ code: "HM2015" }]);
          const message = result.diagnostics[0]?.message ?? "";
          expect(message, argv.join(" ")).toContain(inProject(p, "s3:", "bucket", "x[1].duckdb"));
          expect(message, argv.join(" ")).not.toContain("x1.duckdb");
        }
      },
    );
  });

  it("reads a sqlite path literally inside the project, without expanding *", async () => {
    await withSource(
      "    type: sqlite\n    path: s3://bucket/x*.sqlite\n    table: t\n",
      async (p) => {
        await mkdir(path.join(p, "s3:", "bucket"), { recursive: true });
        await writeFile(path.join(p, "s3:", "bucket", "xa.sqlite"), "");
        for (const argv of [describeOdd, queryOdd]) {
          const result = await cli(argv, p);
          expect(result.code, argv.join(" ")).toBe(1);
          expect(result.diagnostics, argv.join(" ")).toMatchObject([{ code: "HM2015" }]);
          const message = result.diagnostics[0]?.message ?? "";
          expect(message, argv.join(" ")).toContain(inProject(p, "s3:", "bucket", "x*.sqlite"));
          expect(message, argv.join(" ")).not.toContain("xa.sqlite");
        }
      },
    );
  });
});
