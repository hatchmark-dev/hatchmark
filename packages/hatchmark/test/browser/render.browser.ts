/// <reference lib="dom" />
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installHeadlessShell, launchBrowser } from "../../src/cli/browser.js";
import { defaultDeps } from "../../src/cli/commands/build.js";
import { type RenderDeps, render } from "../../src/cli/commands/render.js";
import type { CommandContext } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";
import { buildProject, EXAMPLE, removeProjects, writeExample } from "../node/fixture.js";
import { fromYaml, toYaml } from "../yaml.js";

const TOLERANCE = { channel: 24, share: 0.001 };

interface Case {
  name: string;
  dashboard: string;
  width: number;
  scale: number;
  theme: "light" | "dark";
  filters?: Record<string, string>;
  block?: { id: string; find(page: Page): Locator };
}

let browser: Browser;
let chrome: Browser;
let root: string;

const card = (title: string) => (page: Page) =>
  page.locator("section.hm-card", { has: page.getByRole("heading", { name: title, exact: true }) });

const CASES: Case[] = [
  { name: "sales page, light, desktop", dashboard: "sales", width: 1280, scale: 1, theme: "light" },
  { name: "sales page, dark, phone", dashboard: "sales", width: 390, scale: 2, theme: "dark" },
  {
    name: "explorer page with a custom range and a grain, dark",
    dashboard: "explorer",
    width: 1440,
    scale: 1,
    theme: "dark",
    filters: { period: "2026-08-01..2026-09-30", grain: "week:sunday" },
  },
  {
    name: "line block with a period preset and a grain, dark",
    dashboard: "explorer",
    width: 1024,
    scale: 2,
    theme: "dark",
    filters: { period: "last_30_days", grain: "day" },
    block: { id: "revenue_by_region", find: card("Revenue by region") },
  },
  {
    name: "KPI block, light",
    dashboard: "sales",
    width: 1440,
    scale: 2,
    theme: "light",
    block: { id: "orders", find: (page) => page.locator(".hm-kpi", { hasText: /^Orders/ }) },
  },
  {
    name: "table block, tablet",
    dashboard: "sales",
    width: 768,
    scale: 2,
    theme: "light",
    block: { id: "by_country", find: card("Top countries by revenue") },
  },
  {
    name: "map page with a segment filter",
    dashboard: "regions",
    width: 1280,
    scale: 1,
    theme: "light",
    filters: { segments: "americas" },
  },
  {
    name: "map block with a segment filter, dark",
    dashboard: "regions",
    width: 1280,
    scale: 2,
    theme: "dark",
    filters: { segments: "paid_marketing" },
    block: { id: "countries", find: (page) => page.locator("section.hm-map-card") },
  },
  {
    name: "text block without a title",
    dashboard: "regions",
    width: 1280,
    scale: 2,
    theme: "light",
    block: {
      id: "summary",
      find: (page) => page.locator("section.hm-text", { hasText: /^Revenue was/ }),
    },
  },
  {
    name: "text block with a title, dark",
    dashboard: "regions",
    width: 1280,
    scale: 1,
    theme: "dark",
    block: { id: "about", find: card("About these numbers") },
  },
];

beforeAll(async () => {
  const dashboard = async (name: string) =>
    fromYaml(await readFile(path.join(EXAMPLE, "dashboards", `${name}.yaml`), "utf8"));
  const period = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
  root = await writeExample(
    {},
    {
      sales: await dashboard("sales"),
      explorer: await dashboard("explorer"),
      regions: {
        title: "Regions",
        period,
        filters: [{ type: "segment", id: "segments", segments: ["paid_marketing", "americas"] }],
        blocks: [
          { type: "text", id: "summary", style: "lede", markdown: "Revenue was {{revenue}}." },
          { type: "kpi", id: "revenue", metric: "revenue" },
          { type: "kpi", id: "orders", metric: "orders" },
          {
            type: "text",
            id: "about",
            title: "About these numbers",
            markdown: "Revenue counts **paid orders** net of refunds.",
          },
          {
            type: "map",
            id: "countries",
            geo: "world-countries",
            region: "country",
            value: "revenue",
          },
        ],
      },
    },
  );
  await mkdir(path.join(root, "segments"));
  const segments = {
    paid_marketing: {
      label: "Paid marketing",
      filters: [{ column: "channel", op: "in", values: ["Paid search", "Social", "Affiliate"] }],
    },
    americas: { label: "Americas", filters: [{ column: "region", op: "eq", value: "Americas" }] },
  };
  for (const [name, spec] of Object.entries(segments)) {
    await writeFile(path.join(root, "segments", `${name}.yaml`), toYaml(spec));
  }
  expect((await buildProject(root)).code).toBe(0);
  for (const name of new Set(CASES.map((c) => c.dashboard))) {
    const alone = `${root}-${name}`;
    await cp(root, alone, { recursive: true });
    for (const file of await readdir(path.join(alone, "dashboards"))) {
      if (file !== `${name}.yaml`) await rm(path.join(alone, "dashboards", file));
    }
    await rm(path.join(alone, "dist"), { recursive: true });
    expect((await buildProject(alone)).code).toBe(0);
  }
  browser = await chromium.launch();
  chrome = await chromium.launch({ executablePath: chromium.executablePath() });
});

afterAll(async () => {
  await browser?.close();
  await chrome?.close();
  for (const name of new Set(CASES.map((c) => c.dashboard))) {
    await rm(`${root}-${name}`, { recursive: true, force: true });
  }
  await removeProjects();
});

async function inBrowser(c: Case, using = browser): Promise<Buffer> {
  const context = await using.newContext({
    viewport: { width: c.width, height: 800 },
    deviceScaleFactor: c.scale,
    colorScheme: c.theme,
  });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    const query = new URLSearchParams(c.filters).toString();
    const file = path.join(`${root}-${c.dashboard}`, "dist", c.dashboard, "index.html");
    await page.goto(`file://${file}${query ? `?${query}` : ""}`);
    await page.waitForFunction(
      () => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"),
    );
    await page.evaluate(() => document.fonts.ready);
    expect(errors).toEqual([]);
    const shot = { animations: "disabled", caret: "hide" } as const;
    if (!c.block) return await page.screenshot({ ...shot, fullPage: true });
    const target = c.block.find(page);
    expect(await target.count()).toBe(1);
    return await target.screenshot(shot);
  } finally {
    await context.close();
  }
}

async function rendered(
  c: Case,
  options: { filters?: Record<string, string>; env?: Record<string, string>; out?: string } = {},
): Promise<{ png: Buffer; json: Record<string, unknown> }> {
  const { filters = c.filters, env = {} } = options;
  const out = path.join(root, "renders", `${options.out ?? c.name.replaceAll(/\W+/g, "-")}.png`);
  const args = [
    "render",
    c.dashboard,
    "--json",
    "--cwd",
    root,
    "--out",
    out,
    "--width",
    String(c.width),
    "--scale",
    String(c.scale),
    "--theme",
    c.theme,
    ...(c.block ? ["--block", c.block.id] : []),
    ...Object.entries(filters ?? {}).flatMap(([id, value]) => ["--filter", `${id}=${value}`]),
  ];
  let stdout = "";
  const code = await run(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  const json = JSON.parse(stdout);
  expect(code, stdout).toBe(0);
  return { png: await readFile(out), json };
}

interface Difference {
  sizes: [number, number, number, number];
  differing: number;
  total: number;
}

async function compare(a: Buffer, b: Buffer, channelTolerance: number): Promise<Difference> {
  const page = await browser.newPage();
  try {
    return await page.evaluate(
      async ([first, second, tolerance]) => {
        const pixels = async (base64: string) => {
          const image = new Image();
          image.src = `data:image/png;base64,${base64}`;
          await image.decode();
          const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
          const context = canvas.getContext("2d");
          if (!context) throw new Error("no 2d context");
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, canvas.width, canvas.height);
        };
        const x = await pixels(first);
        const y = await pixels(second);
        const sizes: [number, number, number, number] = [x.width, x.height, y.width, y.height];
        if (x.width !== y.width || x.height !== y.height) {
          return { sizes, differing: x.width * x.height, total: x.width * x.height };
        }
        let differing = 0;
        for (let i = 0; i < x.data.length; i += 4) {
          for (let k = 0; k < 4; k++) {
            if (Math.abs((x.data[i + k] ?? 0) - (y.data[i + k] ?? 0)) > tolerance) {
              differing++;
              break;
            }
          }
        }
        return { sizes, differing, total: x.width * x.height };
      },
      [a.toString("base64"), b.toString("base64"), channelTolerance] as const,
    );
  } finally {
    await page.close();
  }
}

function expectClose(difference: Difference) {
  const [width, height, renderedWidth, renderedHeight] = difference.sizes;
  expect([renderedWidth, renderedHeight]).toEqual([width, height]);
  expect(difference.differing / difference.total).toBeLessThanOrEqual(TOLERANCE.share);
}

describe("hatchmark render matches the built page in a browser", () => {
  it.each(CASES)("$name", async (c) => {
    const [reference, chromeReference, { png, json }, chromeRender] = await Promise.all([
      inBrowser(c),
      inBrowser(c, chrome),
      rendered(c),
      rendered(c, {
        env: { HATCHMARK_BROWSER: chromium.executablePath() },
        out: `${c.name.replaceAll(/\W+/g, "-")}-chrome`,
      }),
    ]);
    const difference = await compare(reference, png, TOLERANCE.channel);
    expectClose(difference);
    expectClose(await compare(chromeReference, chromeRender.png, TOLERANCE.channel));
    expect(chromeRender.json.browser).toMatchObject({ source: "HATCHMARK_BROWSER" });
    const [width, height] = difference.sizes;
    expect(json).toMatchObject({
      ok: true,
      dashboard: c.dashboard,
      width: c.width,
      scale: c.scale,
      theme: c.theme,
      filters: c.filters ?? {},
      pixel_width: width,
      pixel_height: height,
    });
    if (!c.block) expect(width).toBe(c.width * c.scale);
  });

  it("refuses a report text card that draws nothing at once, and renders the one after it", async () => {
    const fence = (...lines: string[]) => ["```hatchmark", ...lines, "```", ""];
    const report = [
      "---",
      "title: Report review",
      "period:",
      "  asOf: latest_data",
      "  range: last_12_months",
      "  compare: previous_period",
      "---",
      "",
      "Report opening.",
      "",
      ...fence("type: text", "id: empty", 'markdown: ""'),
      ...fence("type: text", "id: after", "markdown: Revenue was {{revenue}}."),
    ].join("\n");
    await mkdir(path.join(root, "reports"), { recursive: true });
    await writeFile(path.join(root, "reports", "doc.md"), report);
    expect((await buildProject(root)).code).toBe(0);
    const doc = async (id: string) => {
      let stdout = "";
      const out = path.join(root, "renders", `doc-${id}.png`);
      const code = await run(
        ["render", "doc", "--block", id, "--json", "--cwd", root, "--out", out],
        {
          stdout: (text) => {
            stdout += text;
          },
          stderr: () => {},
          cwd: root,
          env: {},
          stdoutIsTTY: false,
          isAgent: async () => false,
        },
      );
      return { code, json: JSON.parse(stdout) };
    };
    const started = performance.now();
    const empty = await doc("empty");
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(empty.code).not.toBe(0);
    expect(
      empty.json.diagnostics.map((d: { code: string; message: string }) => [d.code, d.message]),
    ).toEqual([["HM0002", 'block "empty" of dashboard "doc" draws nothing on the page']]);
    const after = await doc("after");
    expect(after.code).toBe(0);
    expect(after.json).toMatchObject({ ok: true, block: "after" });
    expect(after.json.pixel_height).toBeGreaterThan(0);
  });

  it("applies filters: the same block without them is a different picture", async () => {
    const withFilters = CASES.find((c) => c.block?.id === "revenue_by_region");
    if (!withFilters) throw new Error("no filtered block case");
    const [filtered, plain] = await Promise.all([
      rendered(withFilters),
      rendered(withFilters, { filters: {}, out: "unfiltered" }),
    ]);
    const difference = await compare(filtered.png, plain.png, TOLERANCE.channel);
    expect(difference.differing / difference.total).toBeGreaterThan(0.01);
  });
});

describe("overlapping renders", () => {
  it("both succeed and both clean up, one finishing while the other is held", async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "hatchmark-render-overlap-"));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    try {
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = () => {};
      const reached = new Promise<void>((resolve) => {
        held = resolve;
      });
      const ctx = (): CommandContext => ({
        io: {
          stdout: () => {},
          stderr: () => {},
          cwd: root,
          env: {},
          stdoutIsTTY: false,
          isAgent: async () => false,
        },
        root,
        mode: "json",
        color: false,
        quiet: false,
      });
      const holding: RenderDeps = {
        ...defaultDeps,
        installHeadlessShell,
        launchBrowser: async (...args) => {
          held();
          await gate;
          return launchBrowser(...args);
        },
      };
      const plain: RenderDeps = { ...defaultDeps, installHeadlessShell, launchBrowser };
      const first = render(
        ctx(),
        ["sales"],
        { block: "orders", out: "overlap-first.png", filters: [], installBrowser: false },
        holding,
      );
      await reached;
      const second = await render(
        ctx(),
        ["sales"],
        { block: "revenue", out: "overlap-second.png", filters: [], installBrowser: false },
        plain,
      );
      expect(second.exitCode).toBe(0);
      release();
      expect((await first).exitCode).toBe(0);
      expect(await readdir(temp)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
      await rm(temp, { recursive: true, force: true });
    }
  });
});
