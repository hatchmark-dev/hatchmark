import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabaseStore } from "../../src/node/database.js";

const create = vi.hoisted(() => vi.fn());
vi.mock("@duckdb/node-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@duckdb/node-api")>()),
  DuckDBInstance: { create },
}));

const DEADLOCK =
  "Invalid Input Error: SQL Server error [1205, severity 13]: Transaction (Process ID 54) was deadlocked on lock resources with another process and has been chosen as the deadlock victim. Rerun the transaction.";
const QUOTING =
  "Invalid Input Error: SQL Server error [207, severity 16]: Invalid column name 'SQL Server error [1205, severity 13]'.";
const source = { type: "sqlserver", table: "dbo.sales", env: "MSSQL" } as const;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function store(failures: (string | undefined)[], password = "fixture-only") {
  create.mockReset();
  const root = await mkdtemp(join(tmpdir(), "hm-deadlock-"));
  roots.push(root);
  const events: string[] = [];
  const staged: string[] = [];
  let attempts = 0;
  create.mockImplementation(async () => {
    const id = ++attempts;
    events.push(`create ${id}`);
    return {
      connect: async () => ({
        run: async (sql: string) => {
          if (sql === "ROLLBACK") events.push(`rollback ${id}`);
          if (!sql.startsWith("COPY")) return;
          const fresh = / TO '([^']+)'/.exec(sql)?.[1];
          if (fresh === undefined) throw new Error("COPY without a staging path");
          staged.push(fresh);
          const failure = failures[id - 1];
          await writeFile(fresh, failure === undefined ? "complete" : "partial");
          if (failure !== undefined) throw new Error(failure);
        },
        runAndReadAll: async (sql: string) => ({
          getRows: () => (sql.startsWith("DESCRIBE") ? [["id", "INTEGER"]] : []),
        }),
        closeSync: () => events.push(`close connection ${id}`),
      }),
      closeSync: () => events.push(`close instance ${id}`),
    };
  });
  return {
    root,
    events,
    staged,
    databases: createDatabaseStore({
      root,
      env: { MSSQL: `Server=local-fixture;Password=${password}` },
      readOnly: true,
    }),
  };
}

describe("SQL Server deadlock victims", { timeout: 20_000 }, () => {
  it("rerun a copy on a new session twice, discard both attempts, and publish the third", async () => {
    const { root, events, staged, databases } = await store([DEADLOCK, DEADLOCK]);
    const copy = await databases.copy("sales", source);
    const final = join(root, copy.file);
    expect(await readFile(final, "utf8")).toBe("complete");
    expect(await readdir(dirname(final))).toEqual(["sales.parquet"]);
    expect(new Set(staged).size).toBe(3);
    expect(events).toEqual(
      [1, 2, 3].flatMap((id) => [
        `create ${id}`,
        `rollback ${id}`,
        `close connection ${id}`,
        `close instance ${id}`,
      ]),
    );
  });

  it("stop after three attempts with the last redacted HM2015 and publish nothing", async () => {
    const { staged, databases } = await store(
      ["first", "second", "third"].map((attempt) => `${DEADLOCK} ${attempt} fixture-only`),
    );
    await expect(databases.copy("sales", source)).rejects.toMatchObject({
      code: "HM2015",
      message: expect.stringMatching(/third \*\*\*$/),
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect(await readdir(dirname(staged[2] ?? ""))).toEqual([]);
  });

  it("do not rerun another SQL Server error that quotes the deadlock text", async () => {
    const { databases } = await store([QUOTING, QUOTING, QUOTING]);
    await expect(databases.copy("sales", source)).rejects.toMatchObject({
      code: "HM2015",
      message: expect.stringContaining("[207,"),
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rerun a deadlock whose error number is also the redacted password", async () => {
    const { databases } = await store([DEADLOCK], "1205");
    await expect(databases.copy("sales", source)).resolves.toMatchObject({ origin: "database" });
    expect(create).toHaveBeenCalledTimes(2);
  });
});
