import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDatabaseStore } from "../../src/node/index.js";
import { credential, LIVE, lit, PROJECT, tempDir } from "./bigquery-harness.js";

vi.setConfig({ testTimeout: 120_000 });

async function rejected(run: Promise<unknown>): Promise<string> {
  return run.then(
    () => "ran",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

describe.skipIf(!LIVE)("locked bigquery session", () => {
  const source = {
    type: "bigquery",
    env: "HM_BQ_CREDENTIAL",
    project: PROJECT,
    query: "SELECT 1 AS id",
  } as never;

  it("reaches BigQuery but refuses settings, extensions and local files when it writes nothing", async () => {
    const root = await tempDir("hm-bq-lock-");
    const secret = path.join(root, "secret.csv");
    await writeFile(secret, "token\nhunter2\n");
    const store = createDatabaseStore({ root, env: credential() });
    try {
      const session = await store.session("orders", source);
      expect(
        (await session.query("SELECT * FROM bigquery_query('hm_db', 'SELECT 42 AS answer')")).rows,
      ).toEqual([[42n]]);
      await session.close();
      const locked = /the configuration has been locked/;
      const denied = /Permission Error: .*disabled .*configuration/;
      const attacks: [string, RegExp][] = [
        ["SET enable_external_access = true", locked],
        ["SET lock_configuration = false", locked],
        ["SET disabled_filesystems = ''", locked],
        ["SET autoload_known_extensions = true", locked],
        ["SET autoinstall_known_extensions = true", locked],
        ["SET allow_community_extensions = true", locked],
        ["INSTALL httpfs", denied],
        ["LOAD httpfs", denied],
        ["SELECT * FROM read_csv(" + lit(secret) + ")", denied],
        ["SELECT content FROM read_text(" + lit(secret) + ")", denied],
        ["COPY (SELECT 1) TO " + lit(path.join(root, "out.csv")), denied],
        ["ATTACH " + lit(path.join(root, "out.duckdb")) + " AS out", denied],
      ];
      for (const [sql, expected] of attacks) {
        const fresh = await store.session("orders", source);
        expect(await rejected(fresh.query(sql)), sql).toMatch(expected);
        await fresh.close();
      }
      expect(await readdir(root)).toEqual(["secret.csv"]);
    } finally {
      await store.close();
    }
  });

  it("still writes the copy of the source", async () => {
    const root = await tempDir("hm-bq-lock-");
    const store = createDatabaseStore({ root, env: credential() });
    try {
      const copy = await store.copy("orders", source);
      expect(copy.file).toMatch(/\.parquet$/);
    } finally {
      await store.close();
    }
  });
});
