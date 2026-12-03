import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createDatabaseStore } from "../../src/node/index.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const ENGINES = {
  postgres: process.env.HM_TEST_POSTGRES_URL,
  mysql: process.env.HM_TEST_MYSQL_URL,
  sqlserver: process.env.HM_TEST_SQLSERVER_URL,
} as const;

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";

async function rejected(run: Promise<unknown>): Promise<string> {
  return run.then(
    () => "ran",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

for (const [type, url] of Object.entries(ENGINES)) {
  describe.skipIf(url === undefined)("locked " + type + " session", () => {
    const source = { type, env: "DB", query: "SELECT 1 AS id" } as never;

    async function setup() {
      const root = await mkdtemp(path.join(tmpdir(), "hm-db-lock-"));
      roots.push(root);
      const secret = path.join(root, "secret.csv");
      await writeFile(secret, "token\nhunter2\n");
      return { root, secret, store: createDatabaseStore({ root, env: { DB: url } }) };
    }

    it.skipIf(type === "sqlserver")(
      "refuses SQL that turns settings back on, loads an extension or touches local files",
      async () => {
        const { root, secret, store } = await setup();
        try {
          const session = await store.session("orders", source);
          expect((await session.query("SELECT 42 AS answer")).rows).toEqual([[42]]);
          await session.close();
          const locked = /the configuration has been locked/;
          const denied = /Permission Error: .*disabled .*configuration/;
          const attacks: [string, RegExp][] = [
            ["SET enable_external_access = true", locked],
            ["SET lock_configuration = false", locked],
            ["SET autoload_known_extensions = true", locked],
            ["SET autoinstall_known_extensions = true", locked],
            ["SET allow_community_extensions = true", locked],
            ["SET allowed_directories = [" + literal(root + path.sep) + "]", locked],
            ["INSTALL httpfs", denied],
            ["LOAD httpfs", denied],
            ["LOAD " + literal(path.join(root, "x.duckdb_extension")), denied],
            ["SELECT * FROM read_csv(" + literal(secret) + ")", denied],
            ["SELECT content FROM read_text(" + literal(secret) + ")", denied],
            ["COPY (SELECT 1) TO " + literal(path.join(root, "out.csv")), denied],
            ["ATTACH " + literal(path.join(root, "out.duckdb")) + " AS out", denied],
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
      },
    );

    it("still writes the copy of the source", async () => {
      const { store } = await setup();
      try {
        const copy = await store.copy("orders", source);
        expect(copy.file).toMatch(/\.parquet$/);
      } finally {
        await store.close();
      }
    });
  });
}
