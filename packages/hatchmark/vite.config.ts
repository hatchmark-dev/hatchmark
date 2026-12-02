import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { defaultClientConditions, defineConfig, type Plugin } from "vite";

const PDFJS_FILES = ["build/pdf.min.mjs", "build/pdf.worker.min.mjs", "LICENSE"];

function copyPdfjs(): Plugin {
  return {
    name: "hatchmark-copy-pdfjs",
    closeBundle() {
      const root = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
      const out = path.join(import.meta.dirname, "assets/runtime/pdfjs");
      mkdirSync(out, { recursive: true });
      for (const file of PDFJS_FILES)
        copyFileSync(path.join(root, file), path.join(out, path.basename(file)));
    },
  };
}

const ENTRIES = {
  main: { entry: "runtime/main.ts", name: "hatchmark", file: "hatchmark.js" },
  periods: { entry: "runtime/periods.ts", name: "hatchmarkPeriods", file: "hatchmark-periods.js" },
  freshness: {
    entry: "runtime/fresh.ts",
    name: "hatchmarkFreshness",
    file: "hatchmark-freshness.js",
  },
} as const;

// Browsers do not load module scripts from file: URLs, so the runtime builds as classic scripts.
export default defineConfig(({ mode }) => {
  const { entry, name, file } = ENTRIES[mode as keyof typeof ENTRIES] ?? ENTRIES.main;
  return {
    logLevel: "warn",
    plugins: entry === ENTRIES.main.entry ? [copyPdfjs()] : [],
    resolve: {
      conditions: ["hatchmark-source", ...defaultClientConditions],
      alias:
        entry === ENTRIES.periods.entry
          ? [
              {
                find: /^@hatchmark\/render\/geo\/us-counties\.js$/,
                replacement: path.join(import.meta.dirname, "runtime/us-counties.ts"),
              },
            ]
          : [],
    },
    build: {
      outDir: "assets/runtime",
      emptyOutDir: entry === ENTRIES.main.entry,
      target: "es2020",
      rollupOptions: { treeshake: { moduleSideEffects: false } },
      lib: { entry, formats: ["iife"], name, fileName: () => file },
    },
  };
});
