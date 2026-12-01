import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { fromYaml, toYaml } from "../yaml.js";
import { copyProject, EXAMPLE, removeProjects } from "./fixture.js";

export const roots: string[] = [];

export async function removeCacheRoots(): Promise<void> {
  await removeProjects();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}

export async function example(): Promise<string> {
  const root = await copyProject(EXAMPLE, "hatchmark-cache-");
  roots.push(root);
  return root;
}

export interface Built {
  code: number;
  report: {
    ok: boolean;
    cache?: { enabled: boolean; hits: number; misses: number; written: number; reason?: string };
  };
  files: Record<string, string>;
}

export async function cliJson(args: string[]): Promise<{ code: number; json: unknown }> {
  let stdout = "";
  const code = await cli([...args, "--json"], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: "/",
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, json: JSON.parse(stdout.trim().split("\n").pop() ?? "null") };
}

export async function build(root: string, cache: boolean): Promise<Built> {
  const out = path.join(root, `out-${crypto.randomUUID()}`);
  const { code, json } = await cliJson([
    "build",
    "--cwd",
    root,
    "--out",
    out,
    ...(cache ? [] : ["--no-cache"]),
  ]);
  const files: Record<string, string> = {};
  if (code === 0) {
    for (const entry of await readdir(out, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(out, file)] = createHash("sha256")
        .update(await readFile(file))
        .digest("hex");
    }
    await rm(out, { recursive: true, force: true });
  }
  return { code, report: json as Built["report"], files };
}

export async function entries(root: string): Promise<string[]> {
  const dir = path.join(root, ".hatchmark", "cache", "v1");
  const out: string[] = [];
  for (const kind of ["q", "h"]) {
    for (const name of await readdir(path.join(dir, kind)).catch(() => [] as string[])) {
      out.push(path.join(dir, kind, name));
    }
  }
  return out.sort();
}

export async function editJson(
  root: string,
  file: string,
  edit: (value: Record<string, any>) => Record<string, unknown>,
): Promise<void> {
  const at = path.join(root, file);
  await writeFile(at, toYaml(edit(fromYaml(await readFile(at, "utf8")))));
}

export const LAST = "105194,2026-10-31T22:54:53Z,C00223,Netherlands,EMEA,Direct,Apparel,paid,66.41";

export async function editInPlace(root: string, from: string, to: string): Promise<void> {
  expect(to.length).toBe(from.length);
  const file = path.join(root, "data", "orders.csv");
  await utimes(file, 1_790_000_000, 1_790_000_000);
  const before = await stat(file);
  const text = await readFile(file, "utf8");
  expect(text.includes(from)).toBe(true);
  await writeFile(file, text.replace(from, to));
  await utimes(file, 1_790_000_000, 1_790_000_000);
  const after = await stat(file);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
}
