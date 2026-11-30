/// <reference lib="dom" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { buildProject, copyProject, EXAMPLE, removeProjects } from "../node/fixture.js";

let root: string;
const F = "```";
const fence = (...l: string[]) => [F + "hatchmark", ...l, F, ""];
const REPORT = [
  "---",
  "title: Break attack",
  "period:",
  "  asOf: 2026-10-31",
  "  range: { start: 2026-10-01, end: 2026-11-01 }",
  "  compare: previous_year",
  "pdf:",
  "  paper: a4",
  "  landscape: true",
  "---",
  "",
  "---",
  "",
  "## SECTIONA",
  "",
  "Revenue {{revenue}}, change {{revenue.change_pct}}, previous {{revenue.previous}}, refunds {{refund_rate}}.",
  "",
  ...fence(
    "type: group",
    "blocks:",
    "  - { type: kpi, metric: revenue }",
    "  - { type: kpi, metric: orders }",
    "  - { type: kpi, metric: avg_order_value }",
    "  - { type: kpi, metric: refund_rate }",
  ),
  "---",
  "",
  "---",
  "",
  "## SECTIONB",
  "",
  ...fence(
    "type: table",
    "by: [country, channel]",
    "metrics: [revenue, orders, avg_order_value, customers]",
    "percentOfTotal: [revenue]",
    "limit: 80",
  ),
  "---",
  "",
  "## SECTIONC",
  "",
  ...fence("type: line", "metrics: [revenue]", "grain: day", "split: region"),
  "---",
  "",
].join("\n");

async function cli(args: string[]) {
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
async function pdf(file: string) {
  const doc = await getDocument({ data: new Uint8Array(await readFile(file)) }).promise;
  const pages: string[] = [];
  let size: number[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    size = page.view.slice(2);
    const c = await page.getTextContent();
    pages.push(c.items.map((i) => ("str" in i ? i.str : "")).join(" "));
  }
  return { pages, size };
}
type Tag = { role?: string; type?: string; id?: string; children?: Tag[] };
async function tagsOf(file: string, text: RegExp) {
  const doc = await getDocument({ data: new Uint8Array(await readFile(file)) }).promise;
  const found: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent({ includeMarkedContent: true });
    const texts = new Map<string, string>();
    let id = "";
    for (const item of content.items as { type?: string; id?: string; str?: string }[]) {
      if (item.type === "beginMarkedContentProps") id = item.id ?? "";
      else if (item.str !== undefined) texts.set(id, (texts.get(id) ?? "") + item.str);
    }
    const walk = (tag: Tag, roles: string[]) => {
      if (tag.type === "content" && text.test(texts.get(tag.id ?? "") ?? "")) {
        found.push(roles.join("/"));
      }
      for (const child of tag.children ?? []) walk(child, tag.role ? [...roles, tag.role] : roles);
    };
    walk((await page.getStructTree()) as Tag, []);
  }
  return found;
}
beforeAll(async () => {
  root = await copyProject(EXAMPLE, "hm-adv-m5-");
  await mkdir(path.join(root, "reports"));
  await writeFile(path.join(root, "reports/brk.md"), REPORT);
  expect((await buildProject(root)).code).toBe(0);
}, 120000);
afterAll(removeProjects);

describe("report page breaks", () => {
  it("start each section on a new page with no blank pages", async () => {
    const out = path.join(root, "brk.pdf");
    const { code, json } = await cli(["brk", "--out", out, "--page-pngs"]);
    const { pages, size } = await pdf(out);
    expect(code).toBe(0);
    expect(json.page_count).toBe(6);
    expect(size.map(Math.round)).toEqual([842, 596]);
    expect(pages.filter((p) => !/SECTION|Country|Revenue/.test(p))).toEqual([]);
    expect(pages.map((p) => p.match(/SECTION[ABC]/)?.[0] ?? "")).toEqual([
      "SECTIONA",
      "SECTIONB",
      "",
      "",
      "",
      "SECTIONC",
    ]);
  }, 180000);

  it("keep a table's footnote with its last rows at every page fill", async () => {
    const full = process.env.HM_SWEEP === "full";
    const cases = [
      ...Array.from({ length: 23 }, (_, i) => ({ limit: 40 + i, totals: true })),
      ...Array.from({ length: 23 }, (_, i) => ({ limit: 40 + i, totals: false })).filter(
        ({ limit }) => full || limit === 61,
      ),
    ];
    const out = path.join(root, "fill.pdf");
    for (const { limit, totals } of cases) {
      const report = REPORT.replace("limit: 80", `limit: ${limit}`);
      await writeFile(
        path.join(root, "reports/fill.md"),
        totals ? report : report.replace("limit: ", "totals: false\nlimit: "),
      );
      expect((await buildProject(root)).code).toBe(0);
      expect((await cli(["fill", "--out", out])).code).toBe(0);
      const { pages } = await pdf(out);
      const at = `limit ${limit}, totals ${totals}`;
      expect(
        pages.filter((p) => !/SECTION[ABC]|Country/.test(p)),
        at,
      ).toEqual([]);
      const table = pages.filter((p) => !/SECTION[AC]/.test(p) && /Country/.test(p));
      expect(
        table.filter((p) => !/Country\s+Channel\b/.test(p)),
        at,
      ).toEqual([]);
      const count = (re: RegExp) => pages.join(" ").match(re)?.length ?? 0;
      expect(count(/Showing \d+ of \d+ rows/g), at).toBe(1);
      expect(count(/\bTotal\b/g), at).toBe(totals ? 1 : 0);
      const noted = pages.find((p) => /Showing \d+ of \d+ rows/.test(p)) ?? "";
      const end = noted.search(totals ? /\bTotal\b/ : /Showing \d+ of/);
      const tail = noted.slice(noted.lastIndexOf("Channel", end), end);
      expect(tail, at).toMatch(/\$\d/);
      const tags = await tagsOf(out, /Showing \d+ of/);
      expect(tags, at).toHaveLength(1);
      expect(tags[0], at).toMatch(/\/Table\/(?:TBody\/)?TR\/TD\/P(?:\/NonStruct)*$/);
    }
  }, 600000);
});
