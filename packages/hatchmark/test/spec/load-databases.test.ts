import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeProjectHost } from "../../src/node/index.js";
import { type DatabaseSchema, loadProject, type ProjectHost } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { CONFIG } from "./helpers.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const NAMES = Array.from({ length: 12 }, (_, i) => `db_${String(i).padStart(2, "0")}`);

async function databaseProject(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-load-databases-"));
  dirs.push(root);
  const sources = Object.fromEntries(
    NAMES.map((name) => [name, { type: "postgres", env: "SHOP_URL", table: name }]),
  );
  await writeFile(path.join(root, "hatchmark.yaml"), toYaml({ ...CONFIG, sources }));
  return root;
}

function slowDatabases(root: string, failing: ReadonlySet<string> = new Set()) {
  const calls: string[] = [];
  let running = 0;
  let most = 0;
  const host: ProjectHost = {
    ...nodeProjectHost(root, {}),
    async database(name): Promise<DatabaseSchema> {
      calls.push(name);
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) =>
        setTimeout(resolve, 20 + (NAMES.length - NAMES.indexOf(name))),
      );
      running--;
      if (failing.has(name)) {
        throw Object.assign(new Error(`cannot reach ${name}`), { code: "HM2015" });
      }
      return {
        columns: [{ name: `${name}_id`, type: "INTEGER" }],
        decimals: [],
        origin: "database",
      };
    },
  };
  return { host, calls, most: () => most };
}

describe("loadProject database sources", () => {
  it("describes them several at a time and reports them in config order", async () => {
    const root = await databaseProject();
    const failing = new Set(["db_03", "db_10"]);
    const slow = slowDatabases(root, failing);
    const { project, diagnostics } = await loadProject(slow.host);
    expect([...slow.calls].sort()).toEqual(NAMES);
    expect(slow.most()).toBeGreaterThan(1);
    expect(slow.most()).toBeLessThanOrEqual(8);
    expect(diagnostics.filter((d) => d.code === "HM2015").map((d) => d.pointer)).toEqual([
      "/sources/db_03",
      "/sources/db_10",
    ]);
    expect([...(project?.missingData ?? [])].sort()).toEqual(["db_03", "db_10"]);
    for (const name of NAMES.filter((n) => !failing.has(n))) {
      expect(project?.columns.get(name)).toEqual([`${name}_id`]);
    }
  });

  it("describes only the database sources it is asked for", async () => {
    const root = await databaseProject();
    const slow = slowDatabases(root);
    const { project, diagnostics } = await loadProject(slow.host, {
      databases: new Set(["db_02", "db_07"]),
    });
    expect([...slow.calls].sort()).toEqual(["db_02", "db_07"]);
    expect(project?.columns.get("db_02")).toEqual(["db_02_id"]);
    expect(project?.columns.has("db_01")).toBe(false);
    expect(project?.missingData.size).toBe(0);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const none = slowDatabases(root);
    await loadProject(none.host, { databases: new Set() });
    expect(none.calls).toEqual([]);
  });
});
