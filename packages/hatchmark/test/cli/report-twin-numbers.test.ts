import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildProject, copyProject, EXAMPLE, removeProjects } from "../node/fixture.js";
import { toYaml } from "../yaml.js";

const F = "```";
const PROSE =
  "Revenue was **{{revenue}}**, {{revenue.change_pct}} against {{revenue.previous}} ({{revenue.change}}). Orders {{orders}}, AOV {{avg_order_value}}, refunds {{refund_rate}}, customers {{customers}}.";
const PERIOD = { asOf: "2026-10-31", range: "last_complete_month", compare: "previous_year" };
const BLOCKS = [
  { type: "kpi", metric: "revenue" },
  { type: "kpi", metric: "refund_rate" },
  { type: "kpi", metric: "avg_order_value" },
  {
    type: "table",
    by: ["country"],
    metrics: ["revenue", "orders", "avg_order_value", "customers"],
    percentOfTotal: ["revenue"],
    limit: 15,
  },
  { type: "bar_list", metric: "revenue", by: "channel" },
];
const REPORT = [
  "---",
  'title: "October <b>review</b> & co"',
  "period:",
  "  asOf: 2026-10-31",
  "  range: last_complete_month",
  "  compare: previous_year",
  "---",
  "",
  PROSE,
  "",
  ...BLOCKS.flatMap((b, i) => [
    F + "hatchmark",
    toYaml(b).trimEnd(),
    F,
    "",
    ...(i === 2 ? ["---", ""] : []),
  ]),
].join("\n");

afterAll(removeProjects);
const visible = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<header[\s\S]*?<\/header>/, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/g, " ");
const numbers = (s: string) => (s.match(/[-+−]?[$]?\d[\d,.]*[%KMB]?/g) ?? []).sort();

describe("a report's numbers", () => {
  it("equal those of the same blocks built as a dashboard", async () => {
    const root = await copyProject(EXAMPLE, "hm-adv-m1-");
    await mkdir(path.join(root, "reports"));
    await writeFile(path.join(root, "reports/oct.md"), REPORT);
    await writeFile(
      path.join(root, "dashboards/twin.yaml"),
      toYaml({
        title: "October review",
        period: PERIOD,
        blocks: [{ type: "text", markdown: PROSE }, ...BLOCKS],
      }),
    );
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const rep = await readFile(path.join(root, "dist/oct/index.html"), "utf8");
    const twin = await readFile(path.join(root, "dist/twin/index.html"), "utf8");
    const a = numbers(visible(rep));
    const b = numbers(visible(twin));
    expect(a.length).toBeGreaterThan(100);
    expect(rep).toContain(
      "<title>October &lt;b&gt;review&lt;/b&gt; &amp; co · Global Sales</title>",
    );
    expect(a).toEqual(b);
  }, 300000);
});
