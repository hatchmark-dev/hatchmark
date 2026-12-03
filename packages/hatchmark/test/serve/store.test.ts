import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunRecord } from "../../src/serve/refresher.js";
import { createStateStore } from "../../src/serve/store.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("the serve state store", () => {
  it("keeps only the hashed files a build wrote, never what a symlink points at", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-store-"));
    dirs.push(dir);
    const store = createStateStore(dir);
    const build = path.join(dir, "build");
    await mkdir(path.join(build, "_hatchmark", "api"), { recursive: true });
    await writeFile(path.join(build, "_hatchmark", "hatchmark.0123456789.js"), "run()");
    await writeFile(path.join(build, "_hatchmark", "api", "dashboards.json"), "{}");
    await symlink("api/dashboards.json", path.join(build, "_hatchmark", "leak.0123456789.json"));
    expect(await store.keepAssets(build, new Date("2026-11-30T06:00:00Z"))).toBe(true);
    expect(await readdir(store.assets)).toEqual(["hatchmark.0123456789.js"]);
  });

  it("keeps nothing when a build's asset directory is a symlink", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-store-"));
    dirs.push(dir);
    const store = createStateStore(dir);
    const build = path.join(dir, "build");
    await mkdir(path.join(dir, "elsewhere"), { recursive: true });
    await mkdir(build, { recursive: true });
    await writeFile(path.join(dir, "elsewhere", "secret.0123456789.json"), "{}");
    await symlink(path.join(dir, "elsewhere"), path.join(build, "_hatchmark"));
    expect(await store.keepAssets(build, new Date("2026-11-30T06:00:00Z"))).toBe(false);
    expect(await readdir(store.assets)).toEqual([]);
  });

  it("writes saves in the order they were made, so an older one never lands last", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-store-"));
    dirs.push(dir);
    const store = createStateStore(dir);
    const heavy = Array.from({ length: 50_000 }, () => ({ codes: ["HM2041"] }) as RunRecord);
    await Promise.all([
      store.saveState({ runs: heavy, late_notified: true }),
      store.save({ runs: [] }, []),
      store.saveState({ runs: [], updated_at: "2026-11-30T06:00:00.000Z" }),
    ]);
    const saved = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8"));
    expect(saved).toEqual({ runs: [], updated_at: "2026-11-30T06:00:00.000Z" });
  });

  it("restores the served build with its generation, the outage and the late notice", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-store-"));
    dirs.push(dir);
    const store = createStateStore(dir);
    const current = store.newBuildDir(new Date("2026-11-30T06:00:00Z"));
    await mkdir(current, { recursive: true });
    const outage = { started_at: "2026-11-30T07:00:00.000Z", timeout_ms: 60_000 };
    await store.saveState({
      current,
      build: "a1b2c3d4e5f6",
      updated_at: "2026-11-30T06:00:00.000Z",
      runs: [],
      outage,
      late_notified: true,
    });
    expect(await store.load()).toEqual({
      current,
      build: "a1b2c3d4e5f6",
      updated_at: "2026-11-30T06:00:00.000Z",
      runs: [],
      outage,
      late_notified: true,
    });
  });
});
