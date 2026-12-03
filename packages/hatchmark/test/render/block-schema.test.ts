import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { blockPayload } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { BLOCK_SCHEMA_FILE, blockSchema } from "../../scripts/block-schema.ts";
import { breakingChanges } from "../../scripts/block-schema-compat.ts";
import { SCHEMA_FILES } from "../../src/spec/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };
import { blockValidator, readSchema } from "./block-validator.js";

describe("block payload schema", () => {
  it("is the schema the payload types generate; run pnpm gen:schema after changing them", () => {
    expect(blockSchema()).toEqual(readSchema(BLOCK_SCHEMA_FILE));
  }, 60_000);

  it("accepts the payload of every block of a built dashboard", () => {
    const validate = blockValidator();
    const data = GLOBAL_SALES as unknown as DashboardData;
    for (const block of data.blocks) {
      const payload = blockPayload(data, block.id, { palette: "berry" });
      expect(validate(payload) ? [] : validate.errors, block.id).toEqual([]);
    }
  });
});

interface Def {
  type?: unknown;
  properties: Record<string, unknown>;
  required: string[];
  anyOf: { $ref: string }[];
  enum: string[];
}

type Defs = Record<"BlockData" | "BlockPayload" | "KpiData" | "PaletteName" | "Value", Def> & {
  SankeyData?: unknown;
};

describe("block payload schema compatibility", () => {
  const before = readSchema(BLOCK_SCHEMA_FILE);
  const changed = (edit: (defs: Defs) => void) => {
    const after = structuredClone(before);
    edit(after.$defs);
    return breakingChanges(before, after);
  };

  it("accepts the same schema and additions", () => {
    expect(breakingChanges(before, before)).toEqual([]);
    expect(
      changed((defs) => {
        defs.KpiData.properties.note = { type: "string" };
        defs.BlockData.anyOf.push({ $ref: "#/$defs/SankeyData" });
        defs.SankeyData = { type: "object", properties: { type: { const: "sankey" } } };
        defs.PaletteName.enum.push("heather");
      }),
    ).toEqual([]);
  });

  it("refuses a removed or renamed field", () => {
    expect(
      changed((defs) => {
        defs.KpiData.properties.previousTotal = defs.KpiData.properties.previousValue;
        delete defs.KpiData.properties.previousValue;
      }),
    ).toContain("payload.block<KpiData>.previousValue: removed");
    expect(
      changed((defs) => {
        delete defs.BlockPayload.properties.heading;
      }),
    ).toContain("payload.heading: removed");
  });

  it("refuses a newly required field, a removed kind, value or type", () => {
    expect(
      changed((defs) => {
        defs.KpiData.required.push("sparkline");
      }),
    ).toContain("payload.block<KpiData>.sparkline: newly required");
    expect(
      changed((defs) => {
        defs.BlockData.anyOf = defs.BlockData.anyOf.filter(
          (alt: { $ref: string }) => alt.$ref !== "#/$defs/CohortData",
        );
      }),
    ).toContain("payload.block: CohortData removed");
    expect(
      changed((defs) => {
        defs.PaletteName.enum = defs.PaletteName.enum.filter((p: string) => p !== "fern");
      }),
    ).toContain('payload.look.palette: value "fern" removed');
    expect(
      changed((defs) => {
        defs.Value.type = "number";
      }).some((c) => c.endsWith("no longer a null")),
    ).toBe(true);
  });

  it("refuses a field that is no longer required, since the server may then omit it", () => {
    expect(
      changed((defs) => {
        defs.KpiData.required = defs.KpiData.required.filter((name) => name !== "metric");
      }),
    ).toContain("payload.block<KpiData>.metric: no longer required");
  });

  it("refuses a type replaced by a union that does not accept it", () => {
    const union = { anyOf: [{ $ref: "#/$defs/TimeAxis" }, { $ref: "#/$defs/CategoryAxis" }] };
    expect(
      changed((defs) => {
        defs.KpiData.properties.metric = union;
      }),
    ).toContain("payload.block<KpiData>.metric: no longer a string");
    expect(
      changed((defs) => {
        defs.KpiData.properties.metric = { anyOf: [...union.anyOf, { type: "string" }] };
      }),
    ).toEqual([]);
    expect(
      changed((defs) => {
        defs.KpiData.properties.title = {
          anyOf: [
            { type: "string", enum: ["Revenue", "Sales"] },
            {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
              additionalProperties: false,
            },
          ],
        };
      }),
    ).toContain("payload.block<KpiData>.title: no longer a string");
  });

  it("accepts a field made nullable, whether a primitive, an object or an array", () => {
    expect(
      changed((defs) => {
        defs.KpiData.properties.title = { type: ["string", "null"] };
      }),
    ).toEqual([]);
    expect(
      changed((defs) => {
        defs.KpiData.properties.current = {
          anyOf: [{ $ref: "#/$defs/DateSpan" }, { type: "null" }],
        };
      }),
    ).toEqual([]);
    expect(
      changed((defs) => {
        const sparkline = defs.KpiData.properties.sparkline as {
          properties: Record<string, unknown>;
        };
        sparkline.properties.values = { anyOf: [sparkline.properties.values, { type: "null" }] };
      }),
    ).toEqual([]);
  });

  it("refuses an object or array field replaced by a union of other shapes", () => {
    expect(
      changed((defs) => {
        defs.KpiData.properties.current = {
          anyOf: [{ $ref: "#/$defs/KpiTarget" }, { type: "null" }],
        };
      }).some((c) => c.startsWith("payload.block<KpiData>.current")),
    ).toBe(true);
    expect(
      changed((defs) => {
        const sparkline = defs.KpiData.properties.sparkline as {
          properties: Record<string, unknown>;
        };
        sparkline.properties.values = {
          anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
        };
      }).some((c) => c.startsWith("payload.block<KpiData>.sparkline.values")),
    ).toBe(true);
  });

  it("refuses a value newly restricted by enum or const", () => {
    expect(
      changed((defs) => {
        (defs.KpiData.properties.title as Record<string, unknown>).enum = ["Revenue", "Sales"];
      }),
    ).toContain('payload.block<KpiData>.title: newly restricted to "Revenue", "Sales"');
    expect(
      changed((defs) => {
        (defs.KpiData.properties.title as Record<string, unknown>).const = "Revenue";
      }),
    ).toContain('payload.block<KpiData>.title: newly restricted to "Revenue"');
  });
});

describe("block payload schema compatibility with the spec schemas it refers to", () => {
  const block = readSchema(BLOCK_SCHEMA_FILE);
  const specs = () =>
    Object.fromEntries(Object.values(SCHEMA_FILES).map((file) => [file, readSchema(file)]));

  it("accepts unchanged spec schemas", () => {
    expect(breakingChanges(block, block, { before: specs(), after: specs() })).toEqual([]);
  });

  it("refuses a spec definition that no longer resolves", () => {
    const after = specs();
    delete after["dashboard.schema.json"].$defs.Comparison;
    expect(breakingChanges(block, block, { before: specs(), after })).toContain(
      "payload.block<KpiData>.compare: dashboard.schema.json#/$defs/Comparison does not resolve",
    );
    const { "dashboard.schema.json": _, ...missing } = specs();
    expect(
      breakingChanges(block, block, { before: specs(), after: missing }).some((c) =>
        c.endsWith("dashboard.schema.json#/$defs/Comparison does not resolve"),
      ),
    ).toBe(true);
  });

  it("accepts a form added anywhere in a spec union, and refuses one removed", () => {
    const form = {
      type: "object",
      properties: { since: { type: "string" } },
      required: ["since"],
      additionalProperties: false,
    };
    const inserted = specs();
    inserted["dashboard.schema.json"].$defs.Range.anyOf.splice(1, 0, form);
    expect(breakingChanges(block, block, { before: specs(), after: inserted })).toEqual([]);
    const dropped = specs();
    const range = dropped["dashboard.schema.json"].$defs.Range;
    range.anyOf = range.anyOf.filter(
      (alt: { required?: string[] }) => alt.required?.[0] !== "to_date",
    );
    expect(
      breakingChanges(block, block, { before: specs(), after: dropped }).some((c) =>
        c.endsWith("{to_date} removed"),
      ),
    ).toBe(true);
  });

  it("refuses a value removed from a spec definition several references deep", () => {
    const after = specs();
    const grain = after["dashboard.schema.json"].$defs.TimeGrain;
    grain.enum = grain.enum.filter((v: string) => v !== "week");
    expect(
      breakingChanges(block, block, { before: specs(), after }).some((c) =>
        c.endsWith('value "week" removed'),
      ),
    ).toBe(true);
  });

  it("refuses a value removed from a spec schema a payload field refers to", () => {
    const after = specs();
    const comparison = after["dashboard.schema.json"].$defs.Comparison.anyOf[0];
    comparison.enum = comparison.enum.filter((v: string) => v !== "previous_period");
    expect(
      breakingChanges(block, block, { before: specs(), after }).some((c) =>
        c.endsWith('value "previous_period" removed'),
      ),
    ).toBe(true);
  });
});
