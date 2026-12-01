import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Durations, parseDurations } from "./test-shards.ts";

const output = new URL("test-durations.json", import.meta.url);
const resultsRoot = process.argv[2] ?? "node_modules/.vite/vitest";
const resultFiles = readdirSync(resultsRoot, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name === "results.json")
  .map((entry) => join(entry.parentPath, entry.name));

const measured: Record<string, number> = {};
for (const file of resultFiles) {
  const results: { projects: Record<string, { files?: Record<string, { duration: number }> }> } =
    JSON.parse(readFileSync(file, "utf8"));
  for (const project of Object.values(results.projects)) {
    for (const [path, { duration }] of Object.entries(project.files ?? {})) {
      if (path.endsWith(".test.ts"))
        measured[path] = Math.max(measured[path] ?? 0, Math.round(duration));
    }
  }
}

const durations: Durations = {
  ...(existsSync(output) ? parseDurations(readFileSync(output, "utf8")) : {}),
  ...measured,
};
const kept = Object.entries(durations)
  .filter(([path]) => existsSync(path))
  .sort(([a], [b]) => (a < b ? -1 : 1));
writeFileSync(output, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
console.log(
  `Wrote durations for ${kept.length} test files from ${resultFiles.length} result caches.`,
);
