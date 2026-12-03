import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDataSession } from "../../src/node/index.js";
import { ownScratch, removeAbandonedScratch } from "../../src/node/scratch.js";
import type { ProjectConfig } from "../../src/spec/index.js";

let base = "";
let saved: string | undefined;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "hatchmark-scratch-test-"));
  saved = process.env.TMPDIR;
});

afterAll(async () => {
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
  await rm(base, { recursive: true, force: true });
});

const old = () => new Date(Date.now() - 11 * 60_000);

async function folder(at: string, heartbeat: "fresh" | "stale" | "none") {
  await mkdir(path.join(at, "inner"), { recursive: true });
  await writeFile(path.join(at, "inner", "copy.parquet"), "x");
  if (heartbeat !== "none") await writeFile(path.join(at, "heartbeat"), "");
  if (heartbeat === "stale") await utimes(path.join(at, "heartbeat"), old(), old());
  if (heartbeat === "none") await utimes(at, old(), old());
}

describe("ownScratch", () => {
  it("keeps a heartbeat, recreates a swept folder and its inner folders, and removes it", async () => {
    const dir = path.join(base, "own", "hatchmark-db-1");
    const inner = path.join(dir, "files");
    const scratch = await ownScratch(dir, [inner]);
    expect((await readdir(dir)).sort()).toEqual(["files", "heartbeat"]);
    await rm(dir, { recursive: true, force: true });
    await scratch.beat();
    expect((await readdir(dir)).sort()).toEqual(["files", "heartbeat"]);
    await scratch.remove();
    expect(existsSync(dir)).toBe(false);
    await scratch.beat();
    expect(existsSync(dir)).toBe(false);
  });
});

describe("removeAbandonedScratch", () => {
  it("removes stale folders with one of the prefixes and keeps live and other folders", async () => {
    const dir = path.join(base, "sweep");
    await folder(path.join(dir, "hatchmark-db-stale"), "stale");
    await folder(path.join(dir, "hatchmark-remote-stale"), "stale");
    await folder(path.join(dir, "hatchmark-remote-old-without-heartbeat"), "none");
    await folder(path.join(dir, "hatchmark-db-live"), "fresh");
    await folder(path.join(dir, "hatchmark-remote-live"), "fresh");
    await folder(path.join(dir, "other-stale"), "stale");
    await removeAbandonedScratch(dir, ["hatchmark-db-", "hatchmark-remote-"]);
    expect((await readdir(dir)).sort()).toEqual([
      "hatchmark-db-live",
      "hatchmark-remote-live",
      "other-stale",
    ]);
  });
});

describe("a data session's start", () => {
  it("sweeps the database stores' abandoned folders and keeps folders Hatchmark didn't create", async () => {
    const temp = path.join(base, "session", "tmp");
    const root = path.join(base, "session", "proj");
    const stateTmp = path.join(root, ".hatchmark", "tmp");
    await mkdir(temp, { recursive: true });
    for (const name of [
      "hatchmark-db-killed",
      "hatchmark-remote-killed",
      "hatchmark-executor-killed",
    ]) {
      await folder(path.join(stateTmp, name), "stale");
    }
    for (const name of ["hatchmark-db-running", "hatchmark-remote-running"])
      await folder(path.join(stateTmp, name), "fresh");
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    for (const name of ["db-backup", "remote-backup", "executor-x"]) {
      await mkdir(path.join(stateTmp, name, "data"), { recursive: true });
      await writeFile(path.join(stateTmp, name, "data", "keep.txt"), "mine");
      await utimes(path.join(stateTmp, name), hourAgo, hourAgo);
    }
    await folder(path.join(temp, "hatchmark-hive-killed"), "stale");
    await folder(path.join(temp, "hatchmark-hive-running"), "fresh");
    await folder(path.join(temp, "unrelated"), "stale");
    process.env.TMPDIR = temp;
    const config = { sources: {} } as unknown as ProjectConfig;
    const session = await openDataSession({ root, config });
    try {
      expect((await readdir(stateTmp)).sort()).toEqual([
        "db-backup",
        "executor-x",
        "hatchmark-db-running",
        "hatchmark-remote-running",
        "remote-backup",
      ]);
      for (const name of ["db-backup", "remote-backup", "executor-x"]) {
        expect(await readFile(path.join(stateTmp, name, "data", "keep.txt"), "utf8")).toBe("mine");
      }
      expect(
        (await readdir(temp)).filter((n) => !n.startsWith("hatchmark-executor-")).sort(),
      ).toEqual(["hatchmark-hive-running", "unrelated"]);
    } finally {
      await session.close();
    }
  });
});
