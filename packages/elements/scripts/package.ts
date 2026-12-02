import { spawnSync } from "node:child_process";
import { access, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { LAZY, swapping } from "./swaps.ts";

const ENGINE = path.join(import.meta.dirname, "../../hatchmark");
const FONTS = path.join(ENGINE, "assets/fonts");
const FONT_URL = /"(?:\.\.\/)+hatchmark\/assets\/fonts\/([\w-]+\.woff2)"/g;

/** Engine code a browser package must never carry: the CLI, data adapters, servers and MCP. */
export const SERVER_ONLY = /packages\/hatchmark\/src\/(?:cli|data|dev|mcp|serve)\/|duckdb|^node:/;

const BUNDLED = new Set(["@hatchmark/render"]);

/**
 * Builds a package for npm into its dist folder: an ESM bundle of each entry with the engine code it
 * uses and the fonts it loads, its declarations, and nothing from SERVER_ONLY. The entries named in
 * lazy load palette, map and cohort drawing on first use, as the served script does.
 */
export async function buildPackage(
  root: string,
  entries: Record<string, string>,
  lazy: string[] = [],
): Promise<string[]> {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
  const external = dependencies
    .filter((name) => !BUNDLED.has(name))
    .flatMap((name) => [name, `${name}/*`]);
  const out = path.join(root, "dist");
  await rm(out, { recursive: true, force: true });
  const groups = [true, false]
    .map((isLazy) => Object.entries(entries).filter(([name]) => lazy.includes(name) === isLazy))
    .filter((group) => group.length > 0);
  const results = await Promise.all(
    groups.map((group) =>
      build({
        entryPoints: Object.fromEntries(
          group.map(([name, entry]) => [name, path.join(root, entry)]),
        ),
        bundle: true,
        splitting: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        target: "es2022",
        jsx: "automatic",
        external,
        conditions: ["hatchmark-source"],
        outdir: out,
        chunkNames: "[name]-[hash]",
        metafile: true,
        write: false,
        plugins: lazy.includes(group[0]?.[0] ?? "") ? [swapping(LAZY)] : [],
        logLevel: "warning",
      }),
    ),
  );
  const inputs = [...new Set(results.flatMap((result) => Object.keys(result.metafile.inputs)))];
  const leaked = inputs.filter((input) => SERVER_ONLY.test(input));
  if (leaked.length > 0) throw new Error(`${manifest.name} would carry ${leaked.join(", ")}`);
  const fonts = new Set<string>();
  await mkdir(out, { recursive: true });
  for (const file of results.flatMap((result) => result.outputFiles)) {
    const text = file.text.replace(FONT_URL, (_, name: string) => {
      fonts.add(name);
      return `"./fonts/${name}"`;
    });
    await writeFile(file.path, text);
  }
  if (fonts.size > 0) {
    await mkdir(path.join(out, "fonts"));
    for (const name of fonts) await copyFile(path.join(FONTS, name), path.join(out, "fonts", name));
  }
  const tsc = spawnSync(
    path.join(root, "../../node_modules/.bin/tsc"),
    ["-p", path.join(root, "tsconfig.build.json")],
    { stdio: "inherit" },
  );
  if (tsc.status !== 0) throw new Error(`declarations for ${manifest.name} failed`);
  const types = path.join(out, "types");
  const declarations = (await readdir(types, { recursive: true }))
    .map((f) => f.split(path.sep).join("/"))
    .filter((f) => f.endsWith(".d.ts"));
  const serverOnly = declarations.filter((f) => SERVER_ONLY.test(f));
  if (serverOnly.length > 0)
    throw new Error(`${manifest.name} would declare ${serverOnly.join(", ")}`);
  const unresolved: string[] = [];
  for (const file of declarations) {
    const text = await readFile(path.join(types, file), "utf8");
    for (const [, specifier] of text.matchAll(/(?:from |import\()"([^"]+)"/g)) {
      if (specifier === undefined) continue;
      if (!specifier.startsWith(".")) {
        const name = specifier.match(/^(@[^/]+\/)?[^/]+/)?.[0] ?? specifier;
        if (!dependencies.includes(name)) unresolved.push(`${file}: ${specifier}`);
        continue;
      }
      const target = path.join(types, path.dirname(file), specifier);
      if (specifier.endsWith(".json")) {
        const source = path.join(root, "../..", path.relative(types, target));
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(source, target);
      } else if (!(await exists(target.replace(/\.js$/, ".d.ts")))) {
        unresolved.push(`${file}: ${specifier}`);
      }
    }
  }
  if (unresolved.length > 0)
    throw new Error(`${manifest.name} declares imports it does not ship: ${unresolved.join(", ")}`);
  return inputs;
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}
