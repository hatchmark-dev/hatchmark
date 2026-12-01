import { readFileSync } from "node:fs";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { BLOCK_SCHEMA_FILE } from "../../scripts/block-schema.ts";
import { SCHEMA_FILES } from "../../src/spec/index.js";

export const readSchema = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../schema/${file}`, import.meta.url), "utf8"));

/** A validator for the committed block payload schema, resolving its references to the spec schemas. */
export function blockValidator(): ValidateFunction {
  const ajv = new Ajv2020({ allErrors: true, strict: false, logger: false });
  for (const file of Object.values(SCHEMA_FILES)) ajv.addSchema(readSchema(file), file);
  return ajv.compile(readSchema(BLOCK_SCHEMA_FILE));
}
