import { describe, expect, it } from "vitest";
import { checkReferences } from "../../src/spec/index.js";
import { plainNumbers, sentenceCount, unsupportedMarkdown } from "../../src/spec/text.js";
import { applyFix, CONFIG, projectFrom } from "./helpers.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const line = (span = 8, height?: string) => ({
  type: "line",
  metrics: ["revenue"],
  grain: "month",
  span,
  ...(height === undefined ? {} : { height }),
});
const text = (markdown: string, extra: Record<string, unknown> = {}) => ({
  type: "text",
  markdown,
  span: 4,
  ...extra,
});

function check(blocks: unknown[], code?: string, theme = "west-coast") {
  const project = projectFrom({
    config: { ...CONFIG, theme },
    dashboards: { sales: { title: "Sales", period: PERIOD, blocks } },
  });
  const found = checkReferences(project).filter((d) => code === undefined || d.code === code);
  const source = project.dashboards.get("sales")?.document.text ?? "";
  return { found, source };
}

const NOTES = [
  "- Revenue was **{{revenue}}**, {{revenue.change_pct}} on last year.",
  "- Orders reached {{orders}}.",
  "- See the [metrics guide](https://hatchmark.dev/docs/metrics).",
].join("\n");

describe("text block rules", () => {
  it("passes a short lede first and a note beside a chart", () => {
    expect(
      check([
        text("Revenue reached **{{revenue}}**, {{revenue.change_pct}} on last year.", {
          style: "lede",
          span: 12,
        }),
        line(),
        text(NOTES, { title: "What moved" }),
      ]).found,
    ).toEqual([]);
  });

  it("HM3020: rejects headings, images, tables and raw HTML, and points at each", () => {
    const { found } = check(
      [
        text(
          [
            "## Summary",
            "Revenue ![chart](a.png) <b>grew</b>.",
            "",
            "| a | b |",
            "|---|---|",
            "<!-- note -->",
            "Not flagged: \\# one, a < b, 3 > 2, #hashtag, and \\<b>.",
          ].join("\n"),
        ),
      ],
      "HM3020",
    );
    expect(found.map((d) => [d.severity, d.message])).toEqual([
      ["error", "a text block does not draw a heading"],
      ["error", "a text block does not draw an image"],
      ["error", "a text block does not draw raw HTML"],
      ["error", "a text block does not draw raw HTML"],
      ["error", "a text block does not draw a table"],
      ["error", "a text block does not draw raw HTML"],
    ]);
    expect(found.every((d) => d.range !== undefined && d.pointer === "/blocks/0/markdown")).toBe(
      true,
    );
  });

  it("HM5050: a lede over two sentences or 140 characters, a note over 7 parts or 600 characters", () => {
    const three = "Revenue rose. Orders rose. Refunds fell.";
    const long = `Revenue ${"grew again ".repeat(14)}this month.`;
    const many = Array.from({ length: 8 }, (_, i) => `- Point ${i + 1}`).join("\n");
    const wordy = "Revenue grew. ".repeat(50);
    const lede = (m: string) => check([text(m, { style: "lede", span: 12 })], "HM5050").found;
    expect(lede(three).map((d) => d.message)).toEqual([
      "a lede is one or two sentences of at most 140 characters, but this one has 3 sentences and 40 characters",
    ]);
    expect(lede(long)).toHaveLength(1);
    expect(lede("Revenue rose. Orders too.")).toEqual([]);
    expect(lede("Revenue rose.\n\nOrders too.")).toHaveLength(1);
    const note = (m: string) => check([text(m, { span: 12 })], "HM5050").found;
    expect(note(many)[0]?.message).toBe(
      "a note holds about 5 list items (at most 7 paragraphs or items and 600 characters), but this one has 8 and 56 characters",
    );
    expect(note(wordy)).toHaveLength(1);
    expect(note(NOTES)).toEqual([]);
  });

  it("HM5051: a text card taller than the charts in its row, never when alone in its row", () => {
    const tall = Array.from(
      { length: 7 },
      (_, i) =>
        `- Point ${i + 1}: revenue moved {{revenue.change_pct}} as the spring catalog reached more stores in the West and the Midwest, while orders held steady.`,
    ).join("\n");
    const beside = check([line(8), text(tall, { title: "Notes" })], "HM5051").found;
    expect(beside).toHaveLength(1);
    expect(beside[0]).toMatchObject({ severity: "warning", pointer: "/blocks/1/markdown" });
    expect(beside[0]?.message).toMatch(
      /^this text card is about \d+ px tall at 1280 px, taller than the 366 px charts in its row, so it stretches the row$/,
    );
    expect(beside[0]?.help).toBe(
      "shorten it, widen it (span 4 now), or move it to its own row with span: 12",
    );
    expect(check([line(6), text(tall, { title: "Notes", span: 6 })], "HM5051").found).toEqual([]);
    expect(check([text(tall, { span: 12 }), line(12)], "HM5051").found).toEqual([]);
    expect(check([line(8), text(NOTES)], "HM5051").found).toEqual([]);
  });

  it("HM5051: measures an East Coast note with its serif title and rule frame", () => {
    const title =
      "Worldwide warehouse revenue and weekly fulfillment results across regional distribution centers";
    const items = Array.from(
      { length: 5 },
      (_, i) => `- ${"sales rose again ".repeat(4)}sa ${i + 1}.`,
    ).join("\n");
    const blocks = [line(8, "compact"), text(items, { title })];
    expect(check(blocks, "HM5051", "east-coast").found).toHaveLength(1);
  });

  it("HM5051: wraps an unbroken word and CJK prose the way the browser does", () => {
    const japanese =
      "海外店舗の売上と注文数が増え、配送にかかる時間は短くなりました。各地域の傾向を比較して、来月の販売計画を見直します。";
    for (const markdown of ["W".repeat(500), japanese.repeat(8)]) {
      const found = check([line(8, "compact"), text(markdown, { title: "Notes" })], "HM5051").found;
      expect(found, markdown.slice(0, 10)).toHaveLength(1);
    }
  });

  it("HM2003: escaped braces and link targets are not references", () => {
    expect(
      check([text("\\{{missing}} and [Docs](/metrics/{{other}})", { span: 12 })], "HM2003").found,
    ).toEqual([]);
    expect(check([text("{{missing}}", { span: 12 })], "HM2003").found).toHaveLength(1);
  });

  it("HM5052: a text block narrower than 4 columns, with a safe fix", () => {
    const { found, source } = check([text(NOTES, { span: 3 })], "HM5052");
    expect(found.map((d) => [d.severity, d.pointer, d.message])).toEqual([
      [
        "warning",
        "/blocks/0/span",
        "a text block needs at least 4 of the 12 columns, but this one has span 3",
      ],
    ]);
    expect(found[0]?.fix?.applicability).toBe("safe");
    expect(applyFix(source, found[0]?.fix)).toContain("span: 4");
  });

  it("HM5053: a lede that is not the first block, or a second lede", () => {
    const lede = text("Revenue rose.", { style: "lede", span: 12 });
    expect(check([line(12), lede], "HM5053").found.map((d) => d.message)).toEqual([
      "a lede opens the page, but this one is not its first block",
    ]);
    const { found, source } = check([lede, line(12), lede], "HM5053");
    expect(found.map((d) => [d.pointer, d.message])).toEqual([
      ["/blocks/2/style", "the page already has a lede (block 0); a page has one"],
    ]);
    expect(found[0]?.fix?.applicability).toBe("unsafe");
    expect(applyFix(source, found[0]?.fix)).toMatch(/style: note/);
  });

  it("HM5054: currency amounts and percentages typed into the prose, not dates, years or counts", () => {
    const flagged = check(
      [text("Revenue was $1.84M, up 9.8% and 0.4 pp; refunds were €12,400 and £3K.")],
      "HM5054",
    ).found;
    expect(flagged.map((d) => d.message)).toEqual([
      '"$1.84M", "9.8%", "0.4 pp", "€12,400", "£3K" are numbers typed into the text, so they do not follow the data or the filters',
    ]);
    expect(flagged[0]?.help).toBe(
      "insert the value with a reference such as {{revenue}} or {{revenue.change_pct}}",
    );
    expect(
      check(
        [
          text(
            "1. In Q3 2026, 3 regions opened on Oct 29 at 9:30; see [2026 plan](https://x.example/2026/50%).\n2. {{revenue.change_pct}} is live.",
          ),
        ],
        "HM5054",
      ).found,
    ).toEqual([]);
  });
});

describe("text helpers", () => {
  it("finds unsupported Markdown only where it is not escaped", () => {
    expect(unsupportedMarkdown("# A\n\\# b\n#c\n<br/>\n\\<i>").map((p) => p.kind)).toEqual([
      "heading",
      "html",
    ]);
  });

  it("counts sentences, not decimals or abbreviations inside a number", () => {
    expect(sentenceCount("Revenue was $1.84M. Orders rose 3.7%! Why?")).toBe(3);
    expect(sentenceCount("One sentence with 1.5 in it")).toBe(1);
  });

  it("reads plain numbers a reader would take for a metric value", () => {
    expect(
      plainNumbers(
        "We took 21,874 orders, 1.84M in sales and 312 returns in 2026 on 10-29, 9:30, 7 days, $5 and 4%.",
      ).map((n) => [n.text.trim(), n.value, n.step]),
    ).toEqual([
      ["21,874", 21874, 1],
      ["1.84M", 1840000, 10000],
      ["312", 312, 1],
    ]);
    expect(plainNumbers("On April 1, 1800 (archive) and in Sept. 1850 and May 1880.")).toEqual([]);
    expect(plainNumbers("Revenue is 1350. Orders were 1,200.").map((n) => n.value)).toEqual([
      1350, 1200,
    ]);
  });
});
