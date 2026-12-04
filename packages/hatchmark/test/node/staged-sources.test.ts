import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { planDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor, openDataSession, openStagedSources } from "../../src/node/index.js";
import { DEFAULT_ANCHORS, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { loadAt, metric, removeProjects, writeProject } from "./fixture.js";

const outside: string[] = [];
afterAll(async () => {
  for (const dir of outside.splice(0)) await rm(dir, { recursive: true, force: true });
  await removeProjects();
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

const LEDGER = "ordered_at,v\n2026-01-15,314159\n";

async function project() {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Staged",
      sources: { ledger: { type: "csv", path: "data/ledger.csv" } },
    },
    "vault/ledger.csv": LEDGER,
    "metrics/top.yaml": metric({ type: "sql", table: "ledger", sql: "max(v)", additive: false }),
    "dashboards/probe.yaml": {
      title: "Probe",
      period: { asOf: "2026-02-28", range: "all_time", compare: "none" },
      blocks: [{ type: "kpi", metric: "top" }],
    },
  });
  await mkdir(path.join(fixture.root, "data"));
  await symlink(
    path.join(fixture.root, "vault", "ledger.csv"),
    path.join(fixture.root, "data", "ledger.csv"),
  );
  const { project: loaded } = await loadAt(fixture.root);
  const config = loaded.config.spec;
  const query = planDashboard(loaded, "probe").plan?.queries[0];
  if (config === undefined || query === undefined) throw new Error("no plan");
  const staged = await openStagedSources({ config, state: path.join(fixture.root, ".hatchmark") });
  const rebuild = async () => {
    const executor = await createDuckDbExecutor({ root: fixture.root, config, staged });
    try {
      const result = await executor.execute(query, {
        asOf: "2026-02-28",
        timezone: "UTC",
        anchors: DEFAULT_ANCHORS,
        bindings: {},
      });
      return result.rows;
    } finally {
      await executor.close();
    }
  };
  const held = async () =>
    (await readdir(staged.dir).catch(() => [] as string[])).filter((e) => /^\d+$/.test(e)).length;
  return { root: fixture.root, config, staged, rebuild, held };
}

describe.skipIf(!(await linksWork()))("staged copies of local sources", () => {
  it("keeps the copy of an unchanged source across executors and data sessions", async () => {
    const p = await project();
    try {
      expect(await p.rebuild()).toEqual([[314159]]);
      expect(await p.rebuild()).toEqual([[314159]]);
      const session = await openDataSession({ root: p.root, config: p.config, staged: p.staged });
      try {
        expect((await session.describe("ledger", 1)).row_count).toBe(1);
      } finally {
        await session.close();
      }
      expect([p.staged.copies, await p.held()]).toEqual([1, 1]);
    } finally {
      await p.staged.close();
    }
    expect(await stat(p.staged.dir).catch(() => undefined)).toBeUndefined();
  });

  it("copies a changed source again and drops the stale copy", async () => {
    const p = await project();
    try {
      expect(await p.rebuild()).toEqual([[314159]]);
      await writeFile(
        path.join(p.root, "vault", "ledger.csv"),
        "ordered_at,v\n2026-01-15,271828\n",
      );
      expect(await p.rebuild()).toEqual([[271828]]);
      expect([p.staged.copies, await p.held()]).toEqual([2, 1]);
    } finally {
      await p.staged.close();
    }
  });

  it("refuses with HM2074 a link pointed outside between rebuilds, and drops its copy", async () => {
    const p = await project();
    try {
      expect(await p.rebuild()).toEqual([[314159]]);
      const away = await mkdtemp(path.join(tmpdir(), "hatchmark-outside-"));
      outside.push(away);
      const inside = path.join(p.root, "vault", "ledger.csv");
      const elsewhere = path.join(away, "ledger.csv");
      await writeFile(elsewhere, LEDGER);
      const { atime, mtime } = await stat(inside);
      await utimes(elsewhere, atime, mtime);
      await rm(path.join(p.root, "data", "ledger.csv"));
      await symlink(elsewhere, path.join(p.root, "data", "ledger.csv"));
      await expect(p.rebuild()).rejects.toMatchObject({ code: "HM2074" });
      expect([p.staged.copies, await p.held()]).toEqual([1, 0]);
    } finally {
      await p.staged.close();
    }
  });
});
