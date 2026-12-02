import type { TextData } from "@hatchmark/render/compiler/dashboard-data.js";
import { cssPaint, DEFAULT_THEME, renderFragment } from "@hatchmark/render/index.js";
import { safeHref } from "@hatchmark/render/spec/text.js";
import { referenceText, renderMarkdown } from "@hatchmark/render/text.js";
import { describe, expect, it } from "vitest";
import { dashboard } from "../../gallery/fixtures.js";

const plain = (raw: string) => `[${raw}]`;
const md = (markdown: string) => renderMarkdown(markdown, plain);

const ctx = { data: dashboard("t", "T", []), theme: DEFAULT_THEME, paint: cssPaint };

describe("text block markdown", () => {
  it("renders paragraphs, soft line breaks, bold and links", () => {
    expect(md("One\ntwo **three**.\n\n[Docs](https://hatchmark.dev/docs) and [here](#top)")).toBe(
      '<p>One two <strong>three</strong>.</p><p><a href="https://hatchmark.dev/docs">Docs</a> and <a href="#top">here</a></p>',
    );
  });

  it("renders bullet and numbered lists, with a numbered list's first number and wrapped items", () => {
    expect(md("- a\n* b\n  more\n\n3. c\n4) d")).toBe(
      '<ul><li>a</li><li>b more</li></ul><ol start="3"><li>c</li><li>d</li></ol>',
    );
    expect(md("Intro\n- a\n- b\nAfter")).toBe("<p>Intro</p><ul><li>a</li><li>b After</li></ul>");
    expect(md("- a\n\nAfter")).toBe("<ul><li>a</li></ul><p>After</p>");
  });

  it("prints raw HTML, headings and other Markdown as text", () => {
    expect(md('<script>alert("x")</script> <b>b</b> & ## h')).toBe(
      "<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &lt;b&gt;b&lt;/b&gt; &amp; ## h</p>",
    );
    expect(md("**unclosed")).toBe("<p>**unclosed</p>");
    expect(md("****")).toBe("<p>****</p>");
  });

  it("keeps only the text of a link whose target could run script or leave the page oddly", () => {
    for (const href of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,x",
      "vbscript:x",
      "//evil.example",
      'https://x.example/"onmouseover="a',
      "/\\evil.example",
      "\\\\evil.example",
      "java\tscript:alert(1)",
      "/docs\u0000x",
      "/docs\u007F",
      "",
    ]) {
      expect(safeHref(href), href).toBe(false);
    }
    expect(md("[go](javascript:alert(document.cookie)) now")).toBe("<p>go now</p>");
    expect(md("[a [nested] label](https://x.example/a_(b))")).toBe(
      '<p><a href="https://x.example/a_(b)">a [nested] label</a></p>',
    );
    for (const href of ["https://x.example", "mailto:a@x.example", "/docs", "../a?b=1#c", "#k"]) {
      expect(safeHref(href), href).toBe(true);
    }
  });

  it("hands each {{reference}} to the caller, also inside bold and links, and honours escapes", () => {
    expect(md("**{{revenue}}** [{{orders.change}}](#o) \\{\\{revenue}} \\*x\\*")).toBe(
      '<p><strong>[{{revenue}}]</strong> <a href="#o">[{{orders.change}}]</a> {{revenue}} *x*</p>',
    );
    expect(md("{{ {nested} }}")).toBe("<p>{{ {nested} }}</p>");
  });

  it("normalises Windows line endings", () => {
    expect(md("a\r\n\r\nb")).toBe("<p>a</p><p>b</p>");
  });
});

describe("text block references", () => {
  const values: TextData["values"] = {
    revenue: {
      value: 1_843_210,
      previousValue: 1_679_402,
      change: 163_808,
      changePct: 0.0975,
      changeKind: "relative",
    },
    avg_order_value: {
      value: 84.12,
      previousValue: 86.37,
      change: -2.25,
      changePct: -0.026,
      changeKind: "relative",
    },
    refund_rate: {
      value: 0.0412,
      previousValue: 0.0386,
      change: 0.0026,
      changePct: 0.0026,
      changeKind: "points",
    },
    customers: { value: 9_412 },
    empty: { value: null, previousValue: null, change: null, changePct: null },
    distinct: { value: null, presetOnly: true },
  };
  const text = (raw: string) => referenceText(raw, values, ctx);

  it("formats every field with the metric's own format, as a KPI headline does", () => {
    expect(text("{{revenue}}")).toBe("$1.84M");
    expect(text("{{revenue.value}}")).toBe("$1.84M");
    expect(text("{{ revenue.previous }}")).toBe("$1.68M");
    expect(text("{{revenue.change}}")).toBe("+$164K");
    expect(text("{{revenue.change_pct}}")).toBe("+9.8%");
    expect(text("{{avg_order_value.change}}")).toBe("\u2212$2.25");
    expect(text("{{avg_order_value.change_pct}}")).toBe("\u22122.6%");
    expect(text("{{refund_rate}}")).toBe("4.1%");
    expect(text("{{refund_rate.change}}")).toBe("+0.26 pp");
    expect(text("{{refund_rate.change_pct}}")).toBe("+0.26 pp");
  });

  it("shows a dash for a missing value, comparison or custom-range value", () => {
    expect(text("{{customers.previous}}")).toBe("\u2014");
    expect(text("{{customers.change_pct}}")).toBe("\u2014");
    expect(text("{{empty}}")).toBe("\u2014");
    expect(text("{{empty.change}}")).toBe("\u2014");
    expect(text("{{distinct}}")).toBe("\u2014");
  });

  it("leaves a reference it has no value for as written", () => {
    expect(text("{{nope}}")).toBeUndefined();
    expect(text("{{revenue.total}}")).toBeUndefined();
    expect(text("{{Bad Name}}")).toBeUndefined();
  });

  it("renders a card with the lede style, a preset note, and escaped values", () => {
    const html = renderFragment(
      dashboard("t", "T", [
        {
          type: "text",
          id: "lede",
          span: 8,
          style: "lede",
          markdown: "Revenue was {{revenue}}; {{distinct}} customers; {{nope}}.",
          values: { revenue: values.revenue, distinct: values.distinct } as TextData["values"],
        },
      ]),
    );
    expect(html).toContain(
      '<section class="hm-card hm-text hm-text-lede" style="--span:8"><div class="hm-prose"><p>Revenue was <span class="hm-ref">$1.84M</span>; <span class="hm-ref">\u2014</span> customers; {{nope}}.</p></div><p class="hm-text-preset">Pick a preset to see distinct</p></section>',
    );
  });
});
