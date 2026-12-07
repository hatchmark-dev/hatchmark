/// <reference lib="dom" />
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { printGeometry } from "../../src/cli/commands/render.js";
import { run } from "../../src/cli/main.js";
import { buildProject, EXAMPLE, removeProjects, writeExample } from "../node/fixture.js";
import { fromYaml } from "../yaml.js";
import { pdfDifference } from "./pdf-difference.js";

let browser: Browser;
let root: string;

const REPORT = `---
title: October business review
period:
  asOf: latest_data
  range: last_complete_month
  compare: previous_year
pdf:
  paper: letter
---

Revenue was **{{revenue}}** in October, {{revenue.change_pct}} against {{revenue.previous}} a year earlier.
Refunds ran at {{refund_rate}} of orders.

\`\`\`hatchmark
type: kpi
metric: revenue
\`\`\`

## Where the growth came from

\`\`\`hatchmark
type: line
title: Revenue by day, by region
metrics: [revenue]
grain: day
split: region
\`\`\`

---

## Countries

\`\`\`hatchmark
type: table
by: [country]
metrics: [revenue, orders]
percentOfTotal: [revenue]
limit: 10
\`\`\`
`;

const OUTER_KEYS = [
  "regional_market_segment_used_for_quarterly_planning_and_territory_assignment_reviews",
  "country_revenue_classification_used_for_quarterly_planning_and_territory_reviews",
  "acquisition_channel_name_used_for_quarterly_planning_and_territory_assignment",
];

const PAPER_PX = { letter: { width: 816, height: 1056 }, a4: { width: 793.701, height: 1122.52 } };

beforeAll(async () => {
  const dashboard = async (name: string) =>
    fromYaml(await readFile(path.join(EXAMPLE, "dashboards", `${name}.yaml`), "utf8"));
  const period = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
  root = await writeExample(
    {},
    {
      sales: await dashboard("sales"),
      explorer: await dashboard("explorer"),
      trends: await dashboard("trends"),
      wide: {
        title: "Wide table",
        period,
        blocks: [
          {
            type: "table",
            id: "wide_table",
            title: "Every metric by country and channel",
            by: ["country", "channel"],
            metrics: [
              "revenue",
              "orders",
              "avg_order_value",
              "refund_rate",
              "customers",
              "placed_orders",
              "refunded_orders",
            ],
            percentOfTotal: ["revenue", "orders"],
            limit: 5,
          },
        ],
      },
      snug: {
        title: "Snug table",
        period,
        blocks: [
          {
            type: "table",
            id: "snug_table",
            by: ["country"],
            metrics: [
              "revenue",
              "orders",
              "avg_order_value",
              "refund_rate",
              "customers",
              "placed_orders",
            ],
            percentOfTotal: ["revenue"],
            limit: 5,
          },
        ],
      },
      ledger: {
        title: "Long ledger",
        period,
        blocks: [
          {
            type: "table",
            id: "ledger_table",
            by: ["country", "channel"],
            metrics: ["revenue", "orders"],
            limit: 100,
          },
        ],
      },
      grouped: {
        title: "Charts and a table in one group",
        period,
        blocks: [
          {
            type: "group",
            direction: "row",
            title: "Joined",
            blocks: [
              ...["revenue", "orders", "customers"].map((metric) => ({
                type: "line",
                id: `${metric}_joined`,
                metrics: [metric],
                grain: "month",
                split: "region",
                height: "tall",
              })),
              { type: "table", id: "joined_table", by: ["region"], metrics: ["revenue"] },
            ],
          },
        ],
      },
      outer: {
        title: "Grouped table wider than the page",
        period,
        blocks: [
          {
            type: "table",
            id: "outer_table",
            by: OUTER_KEYS,
            metrics: ["revenue", "orders"],
            limit: 5,
          },
        ],
      },
      titled: {
        title:
          "International operating results for executive and finance teams, with consolidated revenue, refunds, order volumes and year-over-year performance for every business region",
        period,
        blocks: [{ type: "kpi", metric: "revenue" }],
      },
      long: {
        title: "Long chart",
        period,
        blocks: [
          {
            type: "group",
            direction: "column",
            blocks: ["revenue", "orders", "customers"].map((metric) => ({
              type: "line",
              id: `${metric}_trend`,
              title: `${metric} by month`,
              metrics: [metric],
              grain: "month",
              height: "tall",
            })),
          },
        ],
      },
      subtitles: {
        title: "Subtitle and header check",
        period,
        filters: [{ type: "select", id: "region", label: "Region", column: "region" }],
        blocks: [
          {
            type: "bar",
            id: "default_sub",
            title: "Default subtitle card",
            metrics: ["revenue"],
            by: "region",
            span: 6,
          },
          {
            type: "bar",
            id: "hidden_sub",
            title: "Hidden subtitle card",
            subtitle: false,
            metrics: ["revenue"],
            by: "region",
            span: 6,
          },
          {
            type: "table",
            id: "custom_sub",
            title: "Custom subtitle card",
            subtitle: "Quarterly regional breakdown",
            by: ["region"],
            metrics: ["revenue", "orders"],
            span: 12,
          },
        ],
      },
    },
  );
  const orders = path.join(root, "data", "orders.csv");
  const lines = (await readFile(orders, "utf8")).trimEnd().split("\n");
  const header = lines[0]?.split(",") ?? [];
  const copied = ["region", "country", "channel"].map((column) => header.indexOf(column));
  await writeFile(
    orders,
    `${lines
      .map((line, i) => {
        const cells = line.split(",");
        return [...cells, ...(i === 0 ? OUTER_KEYS : copied.map((at) => cells[at]))].join(",");
      })
      .join("\n")}\n`,
  );
  await mkdir(path.join(root, "reports"));
  await writeFile(path.join(root, "reports", "october.md"), REPORT);
  expect((await buildProject(root)).code).toBe(0);
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

async function cli(args: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  let stdout = "";
  const code = await run(["render", ...args, "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, json: JSON.parse(stdout) };
}

interface PdfText {
  pages: number;
  pageBodies: string[];
  footerItems: string[][];
  size: [number, number];
  body: string;
  footers: string[];
}

const FOOTER_POINTS = 54;

async function pdfText(file: string): Promise<PdfText> {
  const task = getDocument({ data: new Uint8Array(await readFile(file)) });
  const doc = await task.promise;
  let body = "";
  const pageBodies: string[] = [];
  const footerItems: string[][] = [];
  const footers: string[] = [];
  let size: [number, number] = [0, 0];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [, , width, height] = page.view;
    size = [width ?? 0, height ?? 0];
    const content = await page.getTextContent();
    let footer = "";
    let pageBody = "";
    const items: string[] = [];
    for (const item of content.items) {
      if (!("str" in item)) continue;
      const y = item.transform[5] ?? 0;
      if (y < FOOTER_POINTS) {
        footer += `${item.str}${item.hasEOL ? "\n" : " "}`;
        if (item.str.trim() !== "") items.push(item.str.trim());
      } else pageBody += `${item.str}${item.hasEOL ? "\n" : " "}`;
    }
    body += pageBody;
    pageBodies.push(pageBody);
    footerItems.push(items);
    footers.push(footer.replaceAll(/\s+/g, " ").trim());
  }
  const pages = doc.numPages;
  await task.destroy();
  return { pages, pageBodies, footerItems, size, body, footers };
}

const NUMBER = /[$\u2212+-]?\d[\d,]*(?:\.\d+)?(?:[KMB%](?![A-Za-z])| pp\b)?/g;

function numbers(text: string): string[] {
  return (text.match(NUMBER) ?? []).map((n) => n.replaceAll(/\s/g, "").replace(/,$/, "")).sort();
}

async function pageText(
  dashboard: string,
  filters: Record<string, string>,
  viewport: number,
): Promise<string> {
  const context = await browser.newContext({ viewport: { width: viewport, height: 800 } });
  try {
    const page = await context.newPage();
    const query = new URLSearchParams(filters).toString();
    await page.goto(`file://${path.join(root, "dist", dashboard, "index.html")}?${query}`);
    await page.waitForFunction(
      () => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"),
    );
    await page.evaluate(() => document.fonts.ready);
    await page.emulateMedia({ media: "print" });
    return await page.evaluate(() => {
      const shown: string[] = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const element = node.parentElement;
        if (!element || element.closest("script, style, title, desc, .hm-sr")) continue;
        const box = element.getBoundingClientRect();
        if (box.width <= 1 || box.height <= 1) continue;
        if (getComputedStyle(element).visibility === "hidden") continue;
        shown.push(node.textContent ?? "");
      }
      return shown.join(" ");
    });
  } finally {
    await context.close();
  }
}

const CASES = [
  { dashboard: "sales", paper: "letter" as const, landscape: false, filters: {} },
  {
    dashboard: "explorer",
    paper: "a4" as const,
    landscape: true,
    filters: { period: "2026-08-01..2026-09-30", grain: "day" },
  },
  {
    dashboard: "trends",
    paper: "letter" as const,
    landscape: true,
    filters: { grain: "quarter:01-01" },
  },
  { dashboard: "october", paper: "letter" as const, landscape: false, filters: {} },
];

describe("hatchmark render to PDF", () => {
  it.each(CASES)(
    "prints $dashboard on $paper with the numbers the page shows",
    async ({ dashboard, paper, landscape, filters }) => {
      const out = path.join(root, "pdf", `${dashboard}.pdf`);
      const { code, json } = await cli([
        dashboard,
        "--out",
        out,
        "--paper",
        paper,
        ...(landscape ? ["--landscape"] : []),
        "--page-pngs",
        ...Object.entries(filters).flatMap(([id, value]) => ["--filter", `${id}=${value}`]),
      ]);
      expect(code, JSON.stringify(json)).toBe(0);
      const text = await pdfText(out);
      const sheet = landscape
        ? [PAPER_PX[paper].height, PAPER_PX[paper].width]
        : [PAPER_PX[paper].width, PAPER_PX[paper].height];
      text.size.forEach((points, i) => {
        expect(Math.abs(points - (sheet[i] ?? 0) * 0.75)).toBeLessThanOrEqual(1);
      });
      expect(json.page_count).toBe(text.pages);
      const pngs = json.page_pngs as string[];
      expect(pngs).toHaveLength(text.pages);
      for (const png of pngs) {
        const bytes = await readFile(path.resolve(root, png));
        const pixels = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
        pixels.forEach((px, i) => {
          expect(Math.abs(px - 2 * (sheet[i] ?? 0))).toBeLessThanOrEqual(2);
        });
      }
      const geometry = printGeometry(PAPER_PX[paper], landscape);
      const printed = numbers(text.body);
      const shown = numbers(await pageText(dashboard, filters, geometry.viewport));
      expect(printed).toEqual(shown);
      text.footers.forEach((footer, i) => {
        expect(footer).toMatch(/ · Data through Oct 31, 2026, 6:54 PM EDT/);
        expect(footer.endsWith(`${i + 1} / ${text.pages}`)).toBe(true);
        expect(text.footerItems[i]).toContain(`${i + 1} / ${text.pages}`);
      });
    },
  );

  it("prints a report with its page breaks and the paper from its frontmatter", async () => {
    const out = path.join(root, "pdf", "october-a4.pdf");
    const report = REPORT.replace("paper: letter", "paper: a4\n  landscape: true");
    await writeFile(path.join(root, "reports", "october-a4.md"), report);
    const { code, json } = await cli(["october-a4", "--out", out]);
    expect(code, JSON.stringify(json)).toBe(0);
    const text = await pdfText(out);
    text.size.forEach((points, i) => {
      expect(
        Math.abs(points - ([PAPER_PX.a4.height, PAPER_PX.a4.width][i] ?? 0) * 0.75),
      ).toBeLessThanOrEqual(1);
    });
    const countries = text.pageBodies.findIndex((page) => page.includes("Countries"));
    expect(countries).toBeGreaterThan(0);
    expect(text.pageBodies[countries - 1]).toContain("Where the growth came from");
    expect(text.body).toContain("October business review");
  });

  it("writes the same bytes for the same page", async () => {
    const first = path.join(root, "pdf", "first.pdf");
    const second = path.join(root, "pdf", "second.pdf");
    expect((await cli(["sales", "--out", first])).code).toBe(0);
    expect((await cli(["sales", "--out", second])).code).toBe(0);
    const bytes = await readFile(first);
    const other = await readFile(second);
    if (!bytes.equals(other)) {
      const kept = fileURLToPath(
        new URL("../../../../test-results/visual-qa/pdf-same-bytes/", import.meta.url),
      );
      await mkdir(kept, { recursive: true });
      await copyFile(first, path.join(kept, "first.pdf"));
      await copyFile(second, path.join(kept, "second.pdf"));
      expect.fail(`the two PDFs differ; both are in ${kept}\n${pdfDifference(bytes, other)}`);
    }
    expect(bytes.toString("latin1")).toContain("/CreationDate (D:20261031000000+00'00')");
  });

  it("prints the selected filter state in place of the controls", async () => {
    const out = path.join(root, "pdf", "state.pdf");
    const { code } = await cli([
      "explorer",
      "--out",
      out,
      "--filter",
      "period=last_30_days",
      "--filter",
      "grain=month",
    ]);
    expect(code).toBe(0);
    const { body } = await pdfText(out);
    expect(body).toContain("Last 30 days");
    expect(body).toContain("Month");
    expect(body).not.toContain("Week");
    expect(body).not.toContain("Custom range");
  });

  it("shrinks a wide table to fit, and says so when it still does not", async () => {
    const portrait = await cli([
      "wide",
      "--out",
      path.join(root, "pdf", "wide.pdf"),
      "--paper",
      "a4",
    ]);
    expect(portrait.code).toBe(0);
    const diagnostics = portrait.json.diagnostics as { code: string; message: string }[];
    expect(diagnostics.map((d) => d.code)).toEqual(["HM5060"]);
    expect(diagnostics[0]?.message).toContain("wide_table");
    const wide = await pdfText(path.join(root, "pdf", "wide.pdf"));
    const left = [...(diagnostics[0]?.message ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(left.length).toBeGreaterThan(0);
    const note = wide.body.slice(wide.body.indexOf("Left out to"));
    for (const column of left) expect(note).toContain(column);
    const noteAt = wide.body.indexOf("Left out to");
    expect(wide.body.slice(wide.body.lastIndexOf("Country", noteAt), noteAt)).not.toContain(
      left[0],
    );
    const shown = numbers(await pageText("wide", {}, printGeometry(PAPER_PX.a4, false).viewport));
    for (const printed of numbers(wide.body)) {
      const at = shown.indexOf(printed);
      expect(at, `${printed} is not a number the page shows`).toBeGreaterThanOrEqual(0);
      shown.splice(at, 1);
    }
    expect(portrait.json.shrunk_tables).toEqual([{ block: "wide_table", scale: 0.8 }]);
    const snug = await cli(["snug", "--out", path.join(root, "pdf", "snug.pdf"), "--paper", "a4"]);
    expect(snug.code).toBe(0);
    expect(snug.json.diagnostics).toEqual([]);
    const [shrunk] = snug.json.shrunk_tables as { block: string; scale: number }[];
    expect(shrunk?.block).toBe("snug_table");
    expect(shrunk?.scale).toBeGreaterThan(0.8);
    expect(shrunk?.scale).toBeLessThan(1);
    expect((await pdfText(path.join(root, "pdf", "snug.pdf"))).body).not.toContain("Left out");
  });

  it("names each omitted grouping column once in the warning and the printed note", async () => {
    const { code, json } = await cli([
      "outer",
      "--out",
      path.join(root, "pdf", "outer.pdf"),
      "--paper",
      "a4",
    ]);
    expect(code).toBe(0);
    const [warning] = json.diagnostics as { code: string; message: string }[];
    expect(warning?.code).toBe("HM5060");
    const left = [...(warning?.message ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
    const keys = OUTER_KEYS.map((column) => {
      const text = column.replaceAll("_", " ");
      return text.charAt(0).toUpperCase() + text.slice(1);
    });
    expect(left).toContain(keys[1]);
    for (const label of left) expect([...keys, "Revenue", "Orders"]).toContain(label);
    const squash = (text: string) => text.replace(/\s+/g, "");
    const body = squash((await pdfText(path.join(root, "pdf", "outer.pdf"))).body);
    const note = body.slice(body.indexOf("Leftouttofit"));
    for (const label of left) expect(note.split(squash(label)).length - 1, label).toBe(1);
  });

  it("breaks a long table between rows, with its headings on every page and one total", async () => {
    const out = path.join(root, "pdf", "ledger.pdf");
    const { code, json } = await cli(["ledger", "--out", out]);
    expect(code, JSON.stringify(json)).toBe(0);
    expect(json.diagnostics).toEqual([]);
    const text = await pdfText(out);
    const pages = text.pageBodies.filter((page) => /\$[\d.]+K?\s+\d/.test(page));
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(page).toMatch(/Country\s+Channel\s+Revenue\s+Orders/);
    expect(text.body.match(/\bTotal\b/g)).toHaveLength(1);
    expect(pages.at(-1)).toContain("Total");
  });

  it("moves a table that fits on a page to the next page whole", async () => {
    const out = path.join(root, "pdf", "sales-a4-landscape.pdf");
    expect((await cli(["sales", "--out", out, "--paper", "a4", "--landscape"])).code).toBe(0);
    const pages = (await pdfText(out)).pageBodies.filter((page) => /Country\s+Revenue/.test(page));
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("Total");
  });

  it("keeps the page number on one line under a long title", async () => {
    const out = path.join(root, "pdf", "titled.pdf");
    expect((await cli(["titled", "--out", out])).code).toBe(0);
    expect((await pdfText(out)).footerItems[0]).toContain("1 / 1");
  });

  it("prints a page without the tooltip of a chart the pointer was on", async () => {
    const page = await browser.newPage({ viewport: { width: 768, height: 800 } });
    try {
      await page.goto(`file://${path.join(root, "dist", "sales", "index.html")}`);
      await page.evaluate(() => document.fonts.ready);
      await page.locator("figure.hm-chart svg:visible").first().hover();
      await page.locator(".hm-tip:visible").first().waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
      await page.emulateMedia({ media: "print" });
      expect(await page.locator(".hm-tip:visible, .hm-hover:visible").count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it("warns when a group with a table is taller than a page", async () => {
    const { code, json } = await cli(["grouped", "--out", path.join(root, "pdf", "grouped.pdf")]);
    expect(code).toBe(0);
    expect((json.diagnostics as { code: string }[]).map((d) => d.code)).toEqual(["HM5061"]);
  });

  it("warns when a block is taller than a page", async () => {
    const { code, json } = await cli([
      "long",
      "--out",
      path.join(root, "pdf", "long.pdf"),
      "--landscape",
    ]);
    expect(code).toBe(0);
    const diagnostics = json.diagnostics as { code: string; message: string }[];
    expect(diagnostics.map((d) => d.code)).toEqual(["HM5061"]);
    expect(diagnostics[0]?.message).toContain("revenue_trend");
  });

  it("prints header items without a trailing dot and respects block subtitle overrides", async () => {
    const out = path.join(root, "pdf", "subtitles.pdf");
    const { code, json } = await cli(["subtitles", "--out", out]);
    expect(code, JSON.stringify(json)).toBe(0);
    const text = await pdfText(out);
    expect(text.body).toMatch(/Data through [A-Za-z]+ \d+, \d{4}(?!\s*·)/);
    expect(text.body).not.toMatch(/Data through [A-Za-z]+ \d+, \d{4}\s*·/);
    expect(text.body).toContain("Default subtitle card");
    expect(text.body).toContain("Revenue by region");
    expect(text.body).toContain("Hidden subtitle card");
    expect(text.body).toContain("Custom subtitle card");
    expect(text.body).toContain("Quarterly regional breakdown");

    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    try {
      await page.goto(`file://${path.join(root, "dist", "subtitles", "index.html")}`);
      await page.evaluate(() => document.fonts.ready);
      await page.emulateMedia({ media: "print" });

      const afterContents = await page.evaluate(() => {
        const side = document.querySelector(".hm-header-side");
        if (!side) return [];
        return [...side.children].map((el) => ({
          cls: el.className,
          hidden: el.hasAttribute("hidden"),
          after: getComputedStyle(el, "::after").content,
        }));
      });
      const asOf = afterContents.find((c) => c.cls === "hm-asof");
      expect(asOf?.after).toBe("none");
      const select = afterContents.find((c) => c.cls.includes("hm-select"));
      expect(select?.after).toContain("\u00B7");

      const singleAfter = await page.evaluate(() => {
        const side = document.querySelector(".hm-header-side");
        if (!side) return "missing";
        for (const el of [...side.children]) {
          if (
            !el.classList.contains("hm-asof") &&
            !el.classList.contains("hm-sr") &&
            !el.hasAttribute("hidden")
          ) {
            el.remove();
          }
        }
        const dateEl = side.querySelector(".hm-asof");
        return dateEl ? getComputedStyle(dateEl, "::after").content : "missing";
      });
      expect(singleAfter).toBe("none");

      expect(
        await page.locator('[aria-labelledby="hm-default_sub-t"] .hm-card-head p').count(),
      ).toBe(1);
      expect(
        await page.locator('[aria-labelledby="hm-hidden_sub-t"] .hm-card-head p').count(),
      ).toBe(0);
      expect(
        await page.locator('[aria-labelledby="hm-custom_sub-t"] .hm-card-head p').textContent(),
      ).toBe("Quarterly regional breakdown");
    } finally {
      await page.close();
    }
  });
});
