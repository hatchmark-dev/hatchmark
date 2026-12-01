import { describe, expect, it } from "vitest";
import { checkReferences, parseReportFile } from "../../src/spec/index.js";
import { projectFrom } from "./helpers.js";

const FRONT = [
  "---",
  "title: October review",
  "period:",
  "  asOf: latest_data",
  "  range: last_complete_month",
  "  compare: previous_year",
  "---",
];

const fence = (...body: string[]) => ["```hatchmark", ...body, "```"];

const REPORT = [
  ...FRONT,
  "",
  "Revenue was **{{revenue}}**, {{revenue.change_pct}} on last year.",
  "",
  ...fence("type: kpi", "metric: revenue"),
  "",
  "## Orders",
  "",
  "Orders reached {{orders}}.",
  "",
  ...fence("type: line", "metrics: [orders]", "grain: day"),
  "",
  "---",
  "",
  "### By country",
  ...fence("type: table", "by: [country]", "metrics: [revenue]"),
  "",
].join("\n");

function load(text: string, name = "october") {
  const file = parseReportFile(`reports/${name}.md`, text);
  const project = projectFrom({ dashboards: {} });
  project.dashboards.set(file.name, file);
  return { file, found: [...file.diagnostics, ...checkReferences(project)] };
}

describe("Markdown reports", () => {
  it("reads frontmatter, prose and fences as a dashboard, with page breaks", () => {
    const { file, found } = load(REPORT);
    expect(found).toEqual([]);
    expect(file.spec?.title).toBe("October review");
    expect(file.spec?.period).toMatchObject({ range: "last_complete_month" });
    expect(file.spec?.blocks.map((b) => b.type)).toEqual([
      "text",
      "kpi",
      "text",
      "line",
      "text",
      "table",
    ]);
    expect(file.spec?.blocks[2]).toEqual({
      type: "text",
      markdown: "## Orders\n\nOrders reached {{orders}}.",
    });
    expect(file.report).toEqual({ breaks: [4] });
  });

  it("points a block's diagnostics at the report's own lines", () => {
    const text = REPORT.replace("grain: day", "grain: fortnight");
    const { found } = load(text);
    const line = text.split("\n").indexOf("grain: fortnight") + 1;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: "reports/october.md", pointer: "/blocks/3/grain" });
    expect(found[0]?.range?.start).toEqual({ line, column: 8 });
  });

  it("points a prose diagnostic at the word in the report", () => {
    const text = REPORT.replace("Orders reached {{orders}}.", "Orders reached {{orderz}}.");
    const { found } = load(text);
    const line = text.split("\n").indexOf("Orders reached {{orderz}}.") + 1;
    expect(found.map((d) => d.code)).toEqual(["HM2003"]);
    expect(found[0]?.range?.start).toEqual({ line, column: 16 });
  });

  it("warns about a number typed into the prose", () => {
    const text = REPORT.replace("Orders reached {{orders}}.", "Orders reached 12% more.");
    const { found } = load(text);
    expect(found.map((d) => d.code)).toEqual(["HM5054"]);
    expect(found[0]?.range?.start.line).toBe(
      text.split("\n").indexOf("Orders reached 12% more.") + 1,
    );
  });

  it("draws ## and ### headings but rejects # and deeper ones", () => {
    const text = REPORT.replace("## Orders", "# Orders").replace(
      "### By country",
      "#### By country",
    );
    const { found } = load(text);
    expect(found.map((d) => d.code)).toEqual(["HM3020", "HM3020"]);
    expect(found[0]?.help).toContain("## or ###");
  });

  it("skips the length and layout rules a dashboard's text cards follow", () => {
    const long = Array.from({ length: 12 }, (_, i) => `- Point ${i + 1} about {{revenue}}.`);
    const { found } = load([...FRONT, ...long].join("\n"));
    expect(found).toEqual([]);
  });

  it.each([
    [["---", "title: x"], "the frontmatter is not closed", 1],
    [[...FRONT, "```hatchmark", "type: kpi"], "this ```hatchmark fence is not closed", 8],
    [[...FRONT, ...fence()], "this ```hatchmark fence holds no block", 8],
    [
      [...FRONT, ...fence("- type: kpi")],
      "a ```hatchmark fence holds one block, written as a mapping",
      8,
    ],
  ])("HM1010: %j", (lines, message, line) => {
    const { file } = load(lines.join("\n"));
    const found = file.diagnostics.filter((d) => d.code === "HM1010");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ message, severity: "error" });
    expect(found[0]?.range?.start.line).toBe(line);
    expect(file.spec).toBeUndefined();
  });

  it("takes select filters only in the frontmatter and needs a title", () => {
    const selects = load(
      REPORT.replace(
        "---\n\n",
        "filters:\n  - type: select\n    id: region\n    column: region\n    options: [West, East]\n---\n\n",
      ),
    );
    expect(selects.found).toEqual([]);
    expect(selects.file.spec?.filters).toHaveLength(1);
    const grain = load(
      REPORT.replace(
        "---\n\n",
        "filters:\n  - type: grain\n    id: grain\n    options: [day, week]\n    default: day\n---\n\n",
      ),
    );
    expect(grain.found.map((d) => [d.code, d.message])).toEqual([
      ["HM3004", 'invalid type "grain"'],
    ]);
    const untitled = load(REPORT.replace("title: October review\n", ""));
    expect(untitled.found.map((d) => d.code)).toContain("HM3001");
  });

  it("takes pdf settings for render from the frontmatter", () => {
    const { file, found } = load(
      REPORT.replace("---\n\n", "pdf:\n  paper: a4\n  landscape: true\n---\n\n"),
    );
    expect(found).toEqual([]);
    expect(file.report).toEqual({ breaks: [4], pdf: { paper: "a4", landscape: true } });
    expect(file.spec).not.toHaveProperty("pdf");
  });

  it("names reports like dashboards", () => {
    expect(load(REPORT, "October Review").found.map((d) => d.code)).toContain("HM1004");
  });

  it("reads Windows line endings with the same positions", () => {
    const text = REPORT.replace("grain: day", "grain: fortnight").replaceAll("\n", "\r\n");
    const { found } = load(text);
    expect(found[0]?.range?.start).toEqual({
      line: text.split("\r\n").indexOf("grain: fortnight") + 1,
      column: 8,
    });
  });
});
