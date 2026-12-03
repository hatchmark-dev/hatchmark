import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  BaseType,
  createFormatter,
  createParser,
  createProgram,
  DEFAULT_CONFIG,
  type Definition,
  SchemaGenerator,
  type SubNodeParser,
  type SubTypeFormatter,
} from "ts-json-schema-generator";

interface SyntaxNode {
  kind: number;
  typeName?: { kind: number; text?: string };
}

const { SyntaxKind } = createRequire(
  createRequire(import.meta.url).resolve("ts-json-schema-generator"),
)("typescript") as { SyntaxKind: { TypeReference: number; Identifier: number } };

export const BLOCK_SCHEMA_FILE = "block-1.schema.json";

const SPEC_TYPES: Record<string, string> = {
  Format: "metric.schema.json#/$defs/Format",
  RangeSpec: "dashboard.schema.json#/$defs/Range",
  Comparison: "dashboard.schema.json#/$defs/Comparison",
  TimeGrain: "dashboard.schema.json#/$defs/TimeGrain",
  Weekday: "project.schema.json#/$defs/Weekday",
};

class SpecType extends BaseType {
  readonly ref: string;
  constructor(ref: string) {
    super();
    this.ref = ref;
  }
  getId(): string {
    return `spec:${this.ref}`;
  }
}

function specName(node: SyntaxNode): string | undefined {
  if (node.kind !== SyntaxKind.TypeReference || node.typeName?.kind !== SyntaxKind.Identifier)
    return undefined;
  const name = node.typeName.text;
  return name !== undefined && Object.hasOwn(SPEC_TYPES, name) ? name : undefined;
}

class SpecTypeParser implements SubNodeParser {
  supportsNode(node: SyntaxNode): boolean {
    return specName(node) !== undefined;
  }
  createType(node: SyntaxNode): BaseType {
    return new SpecType(SPEC_TYPES[specName(node) as string] as string);
  }
}

class SpecTypeFormatter implements SubTypeFormatter {
  supportsType(type: BaseType): boolean {
    return type instanceof SpecType;
  }
  getDefinition(type: BaseType): Definition {
    return { $ref: (type as SpecType).ref };
  }
  getChildren(): BaseType[] {
    return [];
  }
}

function renameDefinitions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(renameDefinitions);
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key === "definitions" ? "$defs" : key,
      key === "$ref" && typeof value === "string"
        ? value.replace("#/definitions/", "#/$defs/")
        : renameDefinitions(value),
    ]),
  );
}

/**
 * JSON Schema (draft 2020-12) for BlockPayload, generated from the TypeScript types the renderer
 * reads. Spec types point at the spec file schemas beside it instead of being copied.
 */
export function blockSchema(): Record<string, unknown> {
  const config = {
    ...DEFAULT_CONFIG,
    path: fileURLToPath(new URL("../../render/src/payload.ts", import.meta.url)),
    tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    type: "BlockPayload",
    expose: "export" as const,
    topRef: true,
    jsDoc: "extended" as const,
    skipTypeCheck: true,
    additionalProperties: false,
    sortProps: true,
  };
  const program = createProgram(config);
  const parser = createParser(program, config, (chain) => {
    chain.addNodeParser(new SpecTypeParser());
  });
  const formatter = createFormatter(config, (chain) => {
    chain.addTypeFormatter(new SpecTypeFormatter());
  });
  const { $schema: _, ...schema } = new SchemaGenerator(
    program,
    parser,
    formatter,
    config,
  ).createSchema(config.type);
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Hatchmark block payload, version 1",
    ...(renameDefinitions(schema) as Record<string, unknown>),
  };
}
