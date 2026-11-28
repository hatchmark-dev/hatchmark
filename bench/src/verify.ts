import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { mismatch } from "./runs.ts";
import type { Artifact, BenchContext } from "./target.ts";
import { sha256File } from "./util.ts";

export async function hashTree(paths: string[], exclude: string[] = []): Promise<string> {
  const hash = createHash("sha256");
  for (const root of paths) {
    const files = statSync(root).isDirectory()
      ? (readdirSync(root, { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
          .filter((entry) => entry.isFile())
          .filter(
            (entry) => !exclude.includes(relative(root, entry.parentPath).split(sep)[0] ?? ""),
          )
          .map((entry) => join(entry.parentPath, entry.name))
          .sort()
      : [root];
    for (const file of files) {
      hash.update(`${relative(root, file)}\0${await sha256File(file)}\n`);
    }
  }
  return hash.digest("hex");
}

const manifestPath = (ctx: BenchContext, name: string) =>
  join(ctx.work, "manifests", `${name}.json`);

export function saveArtifact(ctx: BenchContext, name: string, artifact: Artifact): void {
  const file = manifestPath(ctx, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(artifact, null, 2)}\n`);
}

export function checkArtifact(ctx: BenchContext, name: string, current: Artifact): void {
  const file = manifestPath(ctx, name);
  if (!existsSync(file)) throw new Error(`${name} has no build manifest; run setup ${name}`);
  const difference = mismatch(JSON.parse(readFileSync(file, "utf8")), current);
  if (difference) {
    throw new Error(
      `${name} was built from other inputs than the current spec, build or data; run setup ${name} again\n${difference}`,
    );
  }
}

export async function verifyStaticBuild(
  ctx: BenchContext,
  csv: string,
  staged: string,
  checkout: string,
): Promise<void> {
  if (!existsSync(csv) || (await sha256File(csv)) !== ctx.dataset.sha256) {
    throw new Error(`${csv} is not the current dataset; run setup again`);
  }
  if (staged !== checkout) {
    throw new Error("the staged spec differs from the checkout's; run setup again");
  }
}
