import { describe, expect, it } from "vitest";
import { checkReferences, parseDiagnostics } from "../../src/spec/index.js";
import { DASHBOARD, projectFrom } from "./helpers.js";

const check = (block: Record<string, unknown>) => {
  const project = projectFrom({
    dashboards: {
      sales: {
        ...DASHBOARD,
        filters: [],
        blocks: [
          {
            type: "map",
            geo: "world-countries",
            region: "country",
            value: "avg_order_value",
            ...block,
          },
        ],
      },
    },
  });
  return [...parseDiagnostics(project), ...checkReferences(project)]
    .filter((d) => d.severity === "error")
    .map((d) => [d.code, d.pointer, d.message, d.help]);
};

describe("map focus checks", () => {
  it("accepts presets and lists of codes and names", () => {
    expect(check({ focus: "europe" })).toEqual([]);
    expect(check({ focus: "South-eastern Asia" })).toEqual([]);
    expect(check({ focus: "Latin America & the Caribbean" })).toEqual([]);
    expect(check({ focus: ["SAU", "eg", "784", "Morocco"] })).toEqual([]);
  });

  it("rejects an unknown preset with a suggestion (HM2057)", () => {
    expect(check({ focus: "western-europ" })).toEqual([
      [
        "HM2057",
        "/blocks/0/focus",
        'there is no focus preset "western-europ"',
        'did you mean "western-europe"? Or list the countries, such as [FRA, DEU, ITA]',
      ],
    ]);
  });

  it("suggests the closest preset for a misspelling", () => {
    expect(check({ focus: "eruope" }).map((d) => d[3])).toEqual([
      'did you mean "europe"? Or list the countries, such as [FRA, DEU, ITA]',
    ]);
  });

  it("rejects unknown, ambiguous and repeated countries at their index (HM2057)", () => {
    expect(check({ focus: ["France", "Narnia", "Congo", "FR"] }).map((d) => d.slice(0, 3))).toEqual(
      [
        ["HM2057", "/blocks/0/focus/1", '"Narnia" in focus matches no country'],
        [
          "HM2057",
          "/blocks/0/focus/2",
          '"Congo" in focus could be Democratic Republic of the Congo (COD) or Republic of the Congo (COG)',
        ],
        ["HM2057", "/blocks/0/focus/3", "focus lists France twice"],
      ],
    );
  });

  it("rejects focus on us-states and on tiles (HM2058)", () => {
    expect(check({ geo: "us-states", focus: "europe" }).map((d) => d.slice(0, 2))).toEqual([
      ["HM2058", "/blocks/0/focus"],
    ]);
    expect(check({ geo: "us-states", shape: "tiles", focus: ["CA"] })).toEqual([
      [
        "HM2058",
        "/blocks/0/focus",
        "focus has no effect on a tile map",
        "remove focus: a tile map always shows every state",
      ],
    ]);
    expect(check({ geo: "us-states", focus: "europe" })[0]?.slice(2)).toEqual([
      "focus has no effect on a us-states map",
      "remove focus, or set geo: world-countries",
    ]);
  });

  it("rejects an empty list in the schema", () => {
    expect(check({ focus: [] }).map((d) => d[1])).toEqual(["/blocks/0/focus"]);
  });
});
