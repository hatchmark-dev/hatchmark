import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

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

// Browsers do not load module scripts from file: URLs, so the runtime builds as classic scripts.
export default defineConfig(({ mode }) => {
  const periods = mode === "periods";
  return {
    logLevel: "warn",
    plugins: periods ? [] : [copyPdfjs()],
    build: {
      outDir: "assets/runtime",
      emptyOutDir: !periods,
      target: "es2020",
      rollupOptions: { treeshake: { moduleSideEffects: false } },
      lib: {
        entry: periods ? "runtime/periods.ts" : "runtime/main.ts",
        formats: ["iife"],
        name: periods ? "hatchmarkPeriods" : "hatchmark",
        fileName: () => (periods ? "hatchmark-periods.js" : "hatchmark.js"),
      },
    },
  };
});
