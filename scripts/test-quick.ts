import { readFileSync } from "node:fs";
import { parseDurations } from "./test-shards.ts";

const QUICK_LIMIT_MS = 10_000;

const durations = parseDurations(
  readFileSync(new URL("test-durations.json", import.meta.url), "utf8"),
);
const slow = Object.entries(durations)
  .filter(([, ms]) => typeof ms === "number" && ms >= QUICK_LIMIT_MS)
  .map(([path]) => `--exclude=${path}`)
  .sort();
console.log(slow.join(" "));
