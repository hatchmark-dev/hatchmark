import { describe, expect, it } from "vitest";
import { dashboard } from "../../gallery/fixtures.js";
import { readTitle } from "../../src/render/text.js";
import { checkReferences, parseSpecFile } from "../../src/spec/index.js";
import { titleMetrics, titleParts, titleText, titleUnclosed } from "../../src/spec/text.js";
import { toYaml } from "../yaml.js";
import { CONFIG, projectFrom } from "./helpers.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const bar = (title: string) => ({ type: "bar", metrics: ["revenue"], by: "channel", title });

function check(blocks: unknown[], period: Record<string, unknown> = PERIOD) {
  const project = projectFrom({
    config: CONFIG,
    dashboards: { sales: { title: "Sales", period, blocks } },
  });
  return checkReferences(project).filter((d) => d.severity === "error");
}

describe("card title references", () => {
  it("reads only {{references}} and backslash braces; Markdown prints as written", () => {
    expect(titleParts("**{{revenue}}** of [all](#x) \\{{orders}} {{ {x} }}")).toEqual([
      { kind: "text", text: "**" },
      { kind: "ref", raw: "{{revenue}}", index: 2 },
      { kind: "text", text: "** of [all](#x) " },
      { kind: "text", text: "{", literal: true },
      { kind: "text", text: "{orders}} {{ {x} }}" },
    ]);
    expect(titleMetrics("{{revenue}} and {{revenue.change_pct}}, {{orders}}")).toEqual([
      "revenue",
      "orders",
    ]);
    expect(titleMetrics(undefined)).toEqual([]);
    expect(titleText("Up {{revenue.change_pct}}", (raw) => `<${raw}>`)).toBe(
      "Up <{{revenue.change_pct}}>",
    );
    expect(titleUnclosed("Revenue {{revenue")).toBe(true);
    expect(titleUnclosed("Braces \\{{revenue")).toBe(false);
    expect(titleUnclosed("Plain title")).toBe(false);
  });

  it("checks a title's references as a text block's", () => {
    expect(check([bar("The US brings in {{revenue}}, {{orders.change_pct}}")])).toEqual([]);
    const found = check([
      bar("{{revnue}}"),
      bar("{{revenue.delta}}"),
      bar("{{Revenue}}"),
      bar("Revenue {{revenue"),
    ]);
    expect(found.map((d) => [d.code, d.pointer])).toEqual([
      ["HM2003", "/blocks/0/title"],
      ["HM2007", "/blocks/1/title"],
      ["HM2007", "/blocks/2/title"],
      ["HM2007", "/blocks/3/title"],
    ]);
    expect(found[0]?.help).toBe('did you mean "revenue"?');
  });

  it("needs a comparison for comparison fields", () => {
    const found = check([bar("{{revenue.previous}}")], { ...PERIOD, compare: "none" });
    expect(found.map((d) => [d.code, d.pointer])).toEqual([["HM2011", "/blocks/0/title"]]);
  });

  it("takes no references in a group's title", () => {
    const file = parseSpecFile(
      "dashboard",
      "dashboards/sales.yaml",
      toYaml({
        title: "Sales",
        period: PERIOD,
        blocks: [{ type: "group", title: "Revenue {{revenue}}", blocks: [bar("A"), bar("B")] }],
      }),
    );
    expect(file.diagnostics).toMatchObject([{ code: "HM3007", pointer: "/blocks/0/title" }]);
  });

  it("draws a dash for a value it does not have, and leaves an unknown reference as written", () => {
    const data = dashboard("t", "T", []);
    const read = (values: Record<string, unknown>) =>
      readTitle(
        {
          type: "text",
          id: "x",
          span: 12,
          markdown: "",
          style: "note",
          values: {},
          title: "{{revenue}} | {{revenue.change_pct}} | {{nothing}}",
          titleValues: values as never,
        },
        { data },
      );
    expect(read({ revenue: { value: null } }).title).toBe("\u2014 | \u2014 | {{nothing}}");
    expect(read({ revenue: { value: null, presetOnly: true } }).title).toBe(
      "\u2014 | \u2014 | {{nothing}}",
    );
    const shown = read({
      revenue: { value: 1_843_210, previousValue: 1_679_402, change: 163_808, changePct: 0.0975 },
    });
    expect(shown.title).toBe("$1.84M | +9.8% | {{nothing}}");
    expect(shown).not.toHaveProperty("titleValues");
  });
});
