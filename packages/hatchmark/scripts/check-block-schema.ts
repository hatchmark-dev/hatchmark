import { readFileSync } from "node:fs";
import { breakingChanges } from "./block-schema-compat.ts";

const [before, after] = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, "utf8")));
if (before === undefined || after === undefined) {
  console.error("usage: node scripts/check-block-schema.ts <schema before> <schema after>");
  process.exit(2);
}
const found = breakingChanges(before, after);
for (const change of found) console.error(change);
if (found.length > 0) {
  console.error(
    `${found.length} incompatible change${found.length === 1 ? "" : "s"} to hatchmark.block/1: make the change additive, or start block/2`,
  );
  process.exit(1);
}
