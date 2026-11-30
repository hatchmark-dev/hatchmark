import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Durations, parseDurations } from "./test-shards.ts";

const output = new URL("test-durations.json", import.meta.url);
const cacheRoot = "node_modules/.vite/vitest";
const resultFiles = readdirSync(cacheRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(cacheRoot, entry.name, "results.json"))
  .filter((file) => existsSync(file));

const durations: Durations = existsSync(output) ? parseDurations(readFileSync(output, "utf8")) : {};
for (const file of resultFiles) {
  const results: { projects: Record<string, { files?: Record<string, { duration: number }> }> } =
    JSON.parse(readFileSync(file, "utf8"));
  for (const project of Object.values(results.projects)) {
    for (const [path, { duration }] of Object.entries(project.files ?? {})) {
      if (path.endsWith(".test.ts")) durations[path] = Math.round(duration);
    }
  }
}

const kept = Object.entries(durations)
  .filter(([path]) => existsSync(path))
  .sort(([a], [b]) => (a < b ? -1 : 1));
writeFileSync(output, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
console.log(
  `Wrote durations for ${kept.length} test files from ${resultFiles.length} result caches.`,
);
