import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { LAZY, type Swap, swapping } from "./swaps.ts";

const ROOT = path.join(import.meta.dirname, "..");
const ENGINE = path.join(ROOT, "../hatchmark");
const OUT = path.join(ENGINE, "assets/runtime/elements");
const SERVED = path.join(ROOT, "src/served");

/** Modules the served script loads from the build or on first use instead of carrying them. */
const SWAPS: Swap[] = [
  [/^\.\/fonts\.js$/, "/elements/src/chart.ts", path.join(SERVED, "fonts.ts")],
  [/^\.\/geo\.js$/, "/elements/src/chart.ts", path.join(SERVED, "geo.ts")],
  [/^\.\/us-counties\.js$/, "/geo/aliases.ts", path.join(ENGINE, "runtime/us-counties.ts")],
  ...LAZY,
];

const result = await build({
  entryPoints: { "hatchmark-elements": path.join(ROOT, "src/served.ts") },
  bundle: true,
  splitting: true,
  format: "esm",
  minify: true,
  target: "es2022",
  outdir: OUT,
  chunkNames: "[name]-[hash]",
  write: false,
  conditions: ["hatchmark-source"],
  plugins: [swapping(SWAPS)],
  logLevel: "warning",
});

const hex = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 10);
const files = result.outputFiles.map((f) => ({ name: path.basename(f.path), text: f.text }));
const renamed = new Map(
  files
    .filter((f) => f.name !== "hatchmark-elements.js")
    .map((f) => [
      f.name,
      `hatchmark-elements-${f.name.replace(/-[A-Z0-9]+\.js$/, "").toLowerCase()}.${hex(f.text)}.js`,
    ]),
);
const relink = (text: string) =>
  text.replace(/"\.\/([^"]+\.js)"/g, (whole, name: string) =>
    renamed.has(name) ? `"./${renamed.get(name)}"` : whole,
  );
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
for (const f of files)
  await writeFile(path.join(OUT, renamed.get(f.name) ?? f.name), relink(f.text));
