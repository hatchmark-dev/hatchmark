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

const FRONT = [
  "---",
  "title: Row attack",
  "period:",
  "  asOf: 2026-10-31",
  "  range: last_complete_month",
  "  compare: previous_year",
  "---",
  "",
];
const CASES: Record<string, string[]> = {
  kpiRow: [
    ...FRONT,
    ...fence("type: kpi", "metric: revenue"),
    "---",
    "",
    ...fence("type: kpi", "metric: refund_rate"),
    "PROSEAFTER",
  ],
  halfCharts: [
    ...FRONT,
    ...fence("type: line", "title: LEFTCHART", "metrics: [revenue]", "grain: day", "span: 6"),
    "---",
    "",
    ...fence("type: bar", "title: RIGHTCHART", "metrics: [revenue]", "by: channel", "span: 6"),
  ],
  textToText: [...FRONT, "FIRSTPROSE {{revenue}}", "", "---", "", "SECONDPROSE {{orders}}"],
};
beforeAll(async () => {
  root = await copyProject(EXAMPLE, "hm-adv-row-");
  await mkdir(path.join(root, "reports"));
  for (const [n, l] of Object.entries(CASES))
    await writeFile(path.join(root, "reports", n.toLowerCase() + ".md"), l.join("\n"));
  const b = await buildProject(root);
  expect(b.code, JSON.stringify(b.report)).toBe(0);
}, 120000);
afterAll(removeProjects);
const PAGES: Record<string, [string, string]> = {
  kpiRow: ["Revenue", "Refund rate"],
  halfCharts: ["LEFTCHART", "RIGHTCHART"],
  textToText: ["FIRSTPROSE", "SECONDPROSE"],
};

describe("a page break between blocks that would share a row", () => {
  for (const [name, [before, after]] of Object.entries(PAGES)) {
    it(`splits them in ${name}`, async () => {
      const out = path.join(root, `${name}.pdf`);
      const { code, json } = await cli([name.toLowerCase(), "--out", out]);
      expect(code).toBe(0);
      expect(json.page_count).toBe(2);
      const { pages } = await pdf(out);
      expect(pages[0]).toContain(before);
      expect(pages[0]).not.toContain(after);
      expect(pages[1]).toContain(after);
      const html = await readFile(path.join(root, `dist/${name.toLowerCase()}/index.html`), "utf8");
      expect(html.match(/<section class="hm-grid(?: hm-break)?">/g)).toEqual([
        '<section class="hm-grid">',
        '<section class="hm-grid hm-break">',
      ]);
    }, 120000);
  }
});
