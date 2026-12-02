import { renderMarkdown } from "@hatchmark/render/text.js";
import { describe, expect, it } from "vitest";
import { checkReferences, parseReportFile } from "../../src/spec/index.js";
import { projectFrom } from "./helpers.js";

const FRONT = [
  "---",
  "title: T",
  "period:",
  "  asOf: latest_data",
  "  range: last_12_months",
  "  compare: previous_period",
  "---",
].join("\n");
const F = "```";
const CASES: Record<string, string> = {
  empty: "",
  onlyDash: "---",
  emptyFront: "---\n---\n",
  scalarFront: "---\nfoo\n---\n",
  listFront: "---\n- a\n---\n",
  badYamlFront: "---\ntitle: [\n---\n",
  tabsFront: "---\n\ttitle: x\n---\n",
  docEndFront: "---\ntitle: x\n...\n---\n",
  bom: "\uFEFF" + FRONT + "\nhi\n",
  crOnly:
    FRONT.replaceAll("\n", "\r") + "\r" + F + "hatchmark\rtype: kpi\rmetric: revenue\r" + F + "\r",
  unclosedEof: FRONT + "\n" + F + "hatchmark",
  unclosedBody: FRONT + "\n" + F + "hatchmark\ntype: kpi\nmetric: revenue",
  nestedOpen:
    FRONT + "\n" + F + "hatchmark\n" + F + "hatchmark\ntype: kpi\nmetric: revenue\n" + F + "\n",
  nestedInScalar:
    FRONT +
    "\n" +
    F +
    "hatchmark\ntype: text\nmarkdown: |\n  " +
    F +
    "\n  x\n  " +
    F +
    "\n" +
    F +
    "\n",
  multiDoc:
    FRONT +
    "\n" +
    F +
    "hatchmark\ntype: kpi\nmetric: revenue\n---\ntype: kpi\nmetric: orders\n" +
    F +
    "\n",
  scalarFence: FRONT + "\n" + F + "hatchmark\nhello\n" + F + "\n",
  nullFence: FRONT + "\n" + F + "hatchmark\n~\n" + F + "\n",
  badYamlFence: FRONT + "\n" + F + "hatchmark\ntype: [kpi\n" + F + "\n",
  unknownMetric:
    FRONT +
    "\n" +
    F +
    "hatchmark\ntype: kpi\nmetric: nope\n" +
    F +
    "\n{{nope}} and {{revenue.nope}}\n",
  frontBlocks:
    FRONT.replace("title: T", "title: T\nblocks:\n  - type: kpi\n    metric: nope") +
    "\nhi {{revenue}}\n",
  frontBadPdf: FRONT.replace("title: T", "title: T\npdf:\n  paper: legal\n  margin: 3"),
  script: FRONT + "\n<script>alert(1)</script>\n",
  imgHeading: FRONT + "\n## <img src=x onerror=alert(1)>\n",
  escapedHtml: FRONT + "\n## \\<script>alert(1)\\</script>\n",
  jsLink: FRONT + "\n## [x](javascript:alert(1))\n\n[y](javascript:alert(1))\n",
  tildeFence: FRONT + "\n~~~hatchmark\ntype: kpi\nmetric: revenue\n~~~\n",
  indentedFence: FRONT + "\n  " + F + "hatchmark\ntype: kpi\nmetric: revenue\n  " + F + "\n",
  otherFenceWithBreak: FRONT + "\n" + F + "yaml\na: 1\n---\nb: 2\n" + F + "\n",
  fourTicks: FRONT + "\n" + F + "hatchmark\ntype: kpi\nmetric: revenue\n" + F + "`\n",
  unclosedRef: FRONT + "\n{{revenue\n",
  astral: FRONT + "\n😀😀 {{nope}}\n",
  emptyHeading: FRONT + "\n##\n\n## \n",
  setext: FRONT + "\nTitle\n===\n",
  thematic: FRONT + "\n***\n\n___\n",
  onlyBreaks: FRONT + "\n---\n---\n",
  nul: FRONT + "\n\u0000\u0001 {{revenue}}\n",
  protoKey: FRONT.replace("title: T", "title: T\n__proto__:\n  polluted: 1"),
  titleHtml: FRONT.replace("title: T", 'title: "</title><script>alert(1)</script>"'),
};

describe("report parsing is total", () => {
  for (const [name, text] of Object.entries(CASES)) {
    it(name, () => {
      const file = parseReportFile("reports/adv.md", text);
      const project = projectFrom({ dashboards: {} });
      project.dashboards.set(file.name, file);
      const found = [...file.diagnostics, ...checkReferences(project)];
      expect(found.filter((d) => d.range === undefined).map((d) => d.code)).toEqual([]);
      const blocks = file.spec?.blocks ?? [];
      const html = blocks.flatMap((b) =>
        b.type === "text" ? [renderMarkdown(b.markdown, () => "N")] : [],
      );
      expect(html.join("")).not.toMatch(/<(script|img)\b|javascript:/i);
      expect({} as Record<string, unknown>).not.toHaveProperty("polluted");
    });
  }

  it("reads one 2 MB paragraph", () => {
    const text = `${FRONT}\n${"word {{revenue}} ".repeat(120000)}\n`;
    const file = parseReportFile("reports/adv.md", text);
    expect(file.spec?.blocks.map((b) => b.type)).toEqual(["text"]);
  });
});
