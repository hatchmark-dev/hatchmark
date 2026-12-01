import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { breakingChanges } from "./block-schema-compat.ts";

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

const besides = (file: string) =>
  Object.fromEntries(
    readdirSync(path.dirname(file))
      .filter((name) => name.endsWith(".schema.json") && name !== path.basename(file))
      .map((name) => [name, read(path.join(path.dirname(file), name))]),
  );

const files = process.argv.slice(2);
const [before, after] = files;
if (before === undefined || after === undefined) {
  console.error(
    "usage: node scripts/check-block-schema.ts <schema before> <schema after>, each beside the spec schemas of its side",
  );
  process.exit(2);
}
const found = breakingChanges(read(before), read(after), {
  before: besides(before),
  after: besides(after),
});
for (const change of found) console.error(change);
if (found.length > 0) {
  console.error(
    `${found.length} incompatible change${found.length === 1 ? "" : "s"} to hatchmark.block/1: make the change additive, or start block/2`,
  );
  process.exit(1);
}
