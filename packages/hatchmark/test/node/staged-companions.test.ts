import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { stagedSources } from "../../src/node/staged.js";
import type { FileSource } from "../../src/spec/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, writeProject } from "./fixture.js";

const MARK = "only-outside-the-project";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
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

const fifos = process.platform !== "win32";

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

async function setup(type: "duckdb" | "sqlite") {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "hatchmark-companions-")));
  dirs.push(base);
  const root = path.join(base, "project");
  const away = path.join(base, "away");
  await mkdir(path.join(root, "data"), { recursive: true });
  await mkdir(away);
  const file = path.join(root, "data", `shop.${type}`);
  await writeFile(file, "main");
  const staged = stagedSources(path.join(base, "staged"));
  const source: FileSource = { type, path: `data/shop.${type}`, table: "t" } as FileSource;
  return { root, away, file, staged, copy: () => staged.copy(root, source, file) };
}

const COMPANIONS = [
  ["duckdb", ".wal"],
  ["sqlite", "-wal"],
  ["sqlite", "-shm"],
  ["sqlite", "-journal"],
] as const;

describe.skipIf(!(await linksWork()))("staged companion files", () => {
  it.each(COMPANIONS)(
    "copies a %s source's %s companion that lies inside the project",
    async (type, suffix) => {
      const p = await setup(type);
      try {
        await writeFile(p.file + suffix, "companion");
        const copy = await p.copy();
        expect(await readFile(copy + suffix, "utf8")).toBe("companion");
      } finally {
        await p.staged.close();
      }
    },
  );

  it.each(COMPANIONS)(
    "refuses and never copies a %s source's %s companion linked outside",
    async (type, suffix) => {
      const p = await setup(type);
      try {
        await writeFile(path.join(p.away, "companion"), MARK);
        await symlink(path.join(p.away, "companion"), p.file + suffix);
        await expect(p.copy()).rejects.toMatchObject({
          code: "HM2074",
          message: expect.stringContaining("leads outside the project through a link"),
        });
        expect(p.staged.copies).toBe(0);
        expect(await holds(p.staged.dir)).toBe(false);
      } finally {
        await p.staged.close();
      }
    },
  );

  it.each(COMPANIONS)(
    "refuses a %s source's %s companion that is a folder",
    async (type, suffix) => {
      const p = await setup(type);
      try {
        await mkdir(p.file + suffix);
        await expect(p.copy()).rejects.toMatchObject({
          code: "HM2010",
          message: expect.stringContaining("is not a regular file"),
        });
        expect(p.staged.copies).toBe(0);
      } finally {
        await p.staged.close();
      }
    },
  );

  it.skipIf(!fifos).each(COMPANIONS)(
    "refuses a %s source's %s companion that is a pipe",
    async (type, suffix) => {
      const p = await setup(type);
      try {
        execFileSync("mkfifo", [p.file + suffix]);
        await expect(p.copy()).rejects.toMatchObject({
          code: "HM2010",
          message: expect.stringContaining("is not a regular file"),
        });
        expect(p.staged.copies).toBe(0);
      } finally {
        await p.staged.close();
      }
    },
  );
});

describe("a source that is not a regular file", () => {
  it.each([
    ["a folder", (file: string) => mkdir(file)],
    ...(fifos ? [["a pipe", async (file: string) => execFileSync("mkfifo", [file])] as const] : []),
  ] as const)(
    "refuses %s in a build without the cache, without saying it changed",
    { timeout: 60_000 },
    async (_, make) => {
      const fixture = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Not a file",
          sources: { orders: { type: "csv", path: "data/orders.csv" } },
        },
        "metrics/count.yaml": metric({ type: "aggregate", table: "orders", aggregate: "count" }),
        "dashboards/probe.yaml": {
          title: "Probe",
          period: { asOf: "2026-02-28", range: "all_time", compare: "none" },
          blocks: [{ type: "kpi", metric: "count" }],
        },
      });
      const file = path.join(fixture.root, "data", "orders.csv");
      await mkdir(path.dirname(file), { recursive: true });
      await make(file);
      const staged = stagedSources(path.join(fixture.root, ".staged"));
      try {
        await expect(
          staged.copy(fixture.root, { type: "csv", path: "data/orders.csv" } as FileSource, file),
        ).rejects.toMatchObject({
          code: "HM2010",
          message: '"data/orders.csv" is not a regular file',
        });
      } finally {
        await staged.close();
      }
      let stdout = "";
      await run(["build", "--json", "--no-cache", "--out", path.join(fixture.root, "dist")], {
        stdout: (t) => {
          stdout += t;
        },
        stderr: () => {},
        cwd: fixture.root,
        env: {},
        stdoutIsTTY: false,
        isAgent: async () => false,
      });
      const messages = (JSON.parse(stdout).diagnostics as { code: string; message: string }[]).map(
        (d) => `${d.code} ${d.message}`,
      );
      expect(messages).toContain('HM2010 "data/orders.csv" is not a regular file');
      expect(messages.join("\n")).not.toMatch(/HM2074|changed while it was read/);
    },
  );
});
