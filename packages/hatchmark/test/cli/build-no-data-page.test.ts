import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { startDevServer } from "../../src/dev/server.js";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { nodeMcpHost } from "../../src/node/index.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function cli(argv: string[], cwd: string) {
  let stdout = "";
  const code = await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, json: () => JSON.parse(stdout) };
}

interface Found {
  code: string;
  severity: string;
  file?: string;
  message: string;
  help?: string;
}

async function build(frontMatter: string[], body: string[], yaml?: string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-empty-page-"));
  dirs.push(dir);
  expect((await cli(["init", "shop"], dir)).code).toBe(0);
  const root = path.join(dir, "shop");
  await writeFile(
    path.join(root, "metrics/revenue_30d.yaml"),
    [
      "label: Revenue, last 30 days",
      "description: Order amounts over the 30 days before each date.",
      "type: aggregate",
      "table: orders",
      "aggregate: sum",
      "column: amount",
      "time: ordered_at",
      "trailing: { days: 30 }",
      "format: { type: currency, currency: USD }",
      "better: up",
      "",
    ].join("\n"),
  );
  const revenue = await readFile(path.join(root, "metrics/revenue.yaml"), "utf8");
  expect(revenue).toMatch(/^time: ordered_at$/m);
  await writeFile(
    path.join(root, "metrics/revenue_untimed.yaml"),
    revenue.replace(/^time: ordered_at\n/m, ""),
  );
  const file = yaml === undefined ? "reports/monthly.md" : "dashboards/monthly.yaml";
  await mkdir(path.join(root, "reports"), { recursive: true });
  await writeFile(
    path.join(root, file),
    yaml === undefined
      ? ["---", "title: Monthly", ...frontMatter, "---", "", ...body, ""].join("\n")
      : ["title: Monthly", ...yaml, ""].join("\n"),
  );
  const checked: Found[] = (await cli(["check", "--json"], root)).json().diagnostics;
  const out = path.join(root, "out");
  const built = await cli(["build", "--json", "--out", out], root);
  const report = built.json();
  const diagnostics: Found[] = report.diagnostics;
  const page = ((report.pages ?? []) as { dashboard: string; data_through?: string }[]).find(
    (p) => p.dashboard === "monthly",
  );
  return {
    code: built.code,
    found: diagnostics
      .filter((d) => d.file === file || d.file === undefined)
      .map((d) => [d.code, d.severity, d.file, d.message]),
    checked: checked.filter((d) => d.code === "HM4029").map((d) => [d.code, d.file, d.message]),
    defaults: checked.filter((d) => d.code === "HM4040" && d.file === file).map((d) => d.message),
    root,
    page,
    html: page ? await readFile(path.join(out, "monthly", "index.html"), "utf8") : "",
  };
}

const leftOutKpi = ["```hatchmark", "type: kpi", "metric: revenue_30d", "```"];
const leftOutWarning = ["HM4023", "warning", "reports/monthly.md", expect.any(String)];
const unusedPeriod = [
  "HM4029",
  "warning",
  "reports/monthly.md",
  "the page sets a period, but no block on it reads data, so the page has no as-of date and the period has no effect",
];

function expectUndated(built: Awaited<ReturnType<typeof build>>) {
  expect(built.code).toBe(0);
  expect(built.page).toBeDefined();
  expect(built.page).not.toHaveProperty("data_through");
  expect(built.html).toContain("<h1>Monthly</h1>");
  expect(built.html).not.toContain("Data through");
  expect(built.html).not.toContain('class="hm-asof"');
  expect(built.html).not.toContain("data-hm-caption");
  expect(built.html).not.toContain("data-hm-period");
}

describe("a page that reads no data", { timeout: 30_000 }, () => {
  it("builds without a date line, period caption or period control when every block is left out", async () => {
    const built = await build([], ["Revenue over the last 30 days.", "", ...leftOutKpi]);
    expect(built.found).toEqual([leftOutWarning]);
    expectUndated(built);
    expect(built.html).toContain("Revenue over the last 30 days.");
  });

  it("builds without a date line, period caption or period control when it has no blocks", async () => {
    const built = await build([], ["Methodology notes only."]);
    expect(built.found).toEqual([]);
    expect(built.checked).toEqual([]);
    expect(built.defaults.filter((m) => m.includes("default period"))).toEqual([]);
    expectUndated(built);
    expect(built.html).toContain("Methodology notes only.");
  });

  it("warns that a period it sets has no effect, whether the as-of is a date or latest_data", async () => {
    for (const asOf of ["latest_data", "2026-01-31"]) {
      const built = await build(
        [`period: { asOf: ${asOf}, range: last_12_months, compare: previous_period }`],
        ["Methodology notes only."],
      );
      expect(built.found).toEqual([unusedPeriod]);
      expect(built.checked).toEqual([[unusedPeriod[0], unusedPeriod[2], unusedPeriod[3]]]);
      expectUndated(built);
    }
  });

  it("warns that a period filter has no effect and shows no period control", async () => {
    const built = await build(
      [],
      [],
      [
        "filters:",
        "  - type: period",
        "    id: window",
        "    options: [last_30_days, last_12_months]",
        "    default: last_12_months",
        "blocks:",
        "  - type: text",
        "    markdown: Methodology notes only.",
      ],
    );
    expect(built.found).toEqual([
      [
        "HM4029",
        "warning",
        "dashboards/monthly.yaml",
        'the page sets a period filter "window", but no block on it reads data, so the page has no as-of date and the period filter "window" has no effect',
      ],
    ]);
    expectUndated(built);
  });

  it("still fails with HM4011 when a block reads data that no source dates, and builds once one does", async () => {
    const kpi = (metric: string) => [
      "```hatchmark",
      "type: kpi",
      `metric: ${metric}`,
      "compare: none",
      "```",
    ];
    const untimed = await build([], ["Notes.", "", ...kpi("revenue_untimed")]);
    expect(untimed.code).toBe(1);
    expect(untimed.found.map((d) => d.slice(0, 2))).toEqual([["HM4011", "error"]]);
    const timed = await build([], ["Notes.", "", ...kpi("revenue")]);
    expect(timed.code).toBe(0);
    expect(timed.found).toEqual([]);
    expect(timed.defaults.filter((m) => m.includes("default period"))).toHaveLength(1);
    expect(timed.page?.data_through).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(timed.html).toContain("Data through");
    expect(timed.html).toContain("data-hm-caption");
  });
});

const noteDashboard = [
  "blocks:",
  "  - type: text",
  "    id: note",
  "    markdown: Methodology notes only.",
];
const noAnswer = [
  "HM4032",
  "error",
  'block "note" reads no data, so it has no numbers to answer with',
];

describe("asking about a page that reads no data", { timeout: 30_000 }, () => {
  it("fails the CLI query with HM4032 rather than answer without an as-of date", async () => {
    const { root } = await build([], [], noteDashboard);
    const asked = await cli(
      ["query", "--json", "--query", JSON.stringify({ dashboard: "monthly", block: "note" })],
      root,
    );
    const report = asked.json();
    expect(asked.code).not.toBe(0);
    expect(report.ok).toBe(false);
    expect(report).not.toHaveProperty("provenance");
    expect((report.diagnostics as Found[]).map((d) => [d.code, d.severity, d.message])).toEqual([
      noAnswer,
    ]);
  });

  it("answers a note beside a block that reads data, with the page's fixed as-of", async () => {
    const { root } = await build(
      [],
      [],
      [
        "period: { asOf: 2026-01-31, range: last_12_months, compare: previous_period }",
        ...noteDashboard,
        "  - type: kpi",
        "    metric: revenue_untimed",
        "    compare: none",
      ],
    );
    const asked = await cli(
      ["query", "--json", "--query", JSON.stringify({ dashboard: "monthly", block: "note" })],
      root,
    );
    const report = asked.json();
    expect(asked.code).toBe(0);
    expect(report.diagnostics).toEqual([]);
    expect(report.provenance.as_of).toBe("2026-01-31");
    expect(report.block).toMatchObject({ id: "note", type: "text" });
  });

  it("fails the MCP query_metric tool with HM4032", async () => {
    const { root } = await build([], [], noteDashboard);
    const [client, server] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), {
      transport: server,
    });
    const c = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await c.connect(client);
      const result = (await c.callTool({
        name: "query_metric",
        arguments: { dashboard: "monthly", block: "note" },
      })) as { isError?: boolean; structuredContent?: { diagnostics?: Found[] } };
      expect(result.isError).toBe(true);
      expect(
        (result.structuredContent?.diagnostics ?? []).map((d) => [d.code, d.severity, d.message]),
      ).toEqual([noAnswer]);
    } finally {
      await c.close();
      await handle.close();
    }
  });

  it("warns in hatchmark dev, as in check and build, that a period on it has no effect", async () => {
    const { root } = await build(
      [],
      [],
      [
        "period: { asOf: latest_data, range: last_12_months, compare: previous_period }",
        ...noteDashboard,
      ],
    );
    const logs: string[] = [];
    const started = await startDevServer({
      root,
      port: 0,
      host: "127.0.0.1",
      log: (text) => logs.push(text),
    });
    if ("report" in started) throw new Error(JSON.stringify(started.report));
    try {
      await started.server.idle();
      expect(logs.join("")).toContain("warning[HM4029]");
      expect(logs.join("")).toContain("dashboards/monthly.yaml");
    } finally {
      await started.server.close();
    }
  });

  it.each([
    ["only a text block", [], []],
    ["a text block and a KPI it leaves out", ["  - type: kpi", "    metric: revenue_30d"], []],
    [
      "a KPI it leaves out and one on a source without the select's column",
      ["  - type: kpi", "    metric: visits", "  - type: kpi", "    metric: revenue_30d"],
      ["window"],
    ],
  ])(
    "links to a page with %s carry only the filters it applies",
    async (_case, blocks, monthly) => {
      const period = [
        "  - type: period",
        "    id: window",
        "    options: [last_30_days, last_12_months]",
        "    default: last_12_months",
      ];
      const { root } = await build(
        [],
        [],
        [
          "filters:",
          ...period,
          "  - type: select",
          "    id: region",
          "    column: region",
          ...noteDashboard,
          ...blocks,
        ],
      );
      const config = path.join(root, "hatchmark.yaml");
      const configYaml = await readFile(config, "utf8");
      expect(configYaml).toMatch(/^sources:\n/m);
      await writeFile(
        config,
        configYaml.replace(
          /^sources:\n/m,
          "sources:\n  visits:\n    type: csv\n    path: data/visits.csv\n",
        ),
      );
      await writeFile(
        path.join(root, "data/visits.csv"),
        "visited_on,page\n2026-01-05,home\n2026-01-06,pricing\n",
      );
      await writeFile(
        path.join(root, "metrics/visits.yaml"),
        [
          "label: Visits",
          "type: aggregate",
          "table: visits",
          "aggregate: count",
          "time: visited_on",
          "format: { type: number }",
          "better: up",
          "",
        ].join("\n"),
      );
      const sales = path.join(root, "dashboards/sales.yaml");
      const salesYaml = await readFile(sales, "utf8");
      expect(salesYaml).toContain("filters:\n  - type: select\n");
      await writeFile(sales, salesYaml.replace("filters:\n", `filters:\n${period.join("\n")}\n`));
      const links = (html: string) =>
        JSON.parse(html.match(/data-hm-pages[^>]*>(.*?)<\/script>/)?.[1] ?? "null");
      const expected = { monthly, sales: ["window", "region"] };

      const hasSelect = (html: string) => /<div class="hm-select[ "]/.test(html);

      const out = path.join(root, "out");
      expect((await cli(["build", "--json", "--out", out], root)).code).toBe(0);
      const built = (page: string) => readFile(path.join(out, page, "index.html"), "utf8");
      expect(links(await built("sales"))).toEqual(expected);
      expect(hasSelect(await built("sales"))).toBe(true);
      expect(hasSelect(await built("monthly"))).toBe(false);

      const started = await startDevServer({ root, port: 0, host: "127.0.0.1", log: () => {} });
      if ("report" in started) throw new Error(JSON.stringify(started.report));
      try {
        await started.server.idle();
        const served = async (page: string) =>
          (await fetch(new URL(`/${page}/`, started.server.url))).text();
        expect(links(await served("sales"))).toEqual(expected);
        expect(hasSelect(await served("sales"))).toBe(true);
        expect(hasSelect(await served("monthly"))).toBe(false);
      } finally {
        await started.server.close();
      }
    },
  );
});
