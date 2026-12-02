import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeProjectHost } from "../../src/node/index.js";
import { API_PATH, EMBED_PATH } from "../../src/serve/api.js";
import {
  checkReferences,
  loadProject,
  parseDiagnostics,
  RESERVED_PAGE_FOLDERS,
} from "../../src/spec/index.js";
import { fromYaml, toYaml } from "../yaml.js";
import { applyFix, CONFIG, DASHBOARD, METRICS } from "./helpers.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempProject(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-load-"));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  return root;
}

describe("loadProject", () => {
  it("reports a missing config", async () => {
    const root = await tempProject({});
    const { project, diagnostics } = await loadProject(nodeProjectHost(root));
    expect(project).toBeUndefined();
    expect(diagnostics).toMatchObject([{ code: "HM1005" }]);
  });

  it("loads metrics and dashboards in name order and checks data files", async () => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml(CONFIG),
      "data/orders.csv": '\ufeffamount,"region, US"\r\n1,West\n',
      "metrics/revenue.yaml": toYaml(METRICS.revenue),
      "metrics/orders.yaml": toYaml(METRICS.orders),
      "metrics/notes.txt": "ignored",
      "dashboards/sales.yaml": toYaml(DASHBOARD),
    });
    const { project, diagnostics } = await loadProject(nodeProjectHost(root));
    expect([...(project?.metrics.keys() ?? [])]).toEqual(["orders", "revenue"]);
    expect(project?.dashboards.get("sales")?.file).toBe("dashboards/sales.yaml");
    expect(project && parseDiagnostics(project)).toEqual([]);
    expect(diagnostics).toMatchObject([
      { code: "HM2010", pointer: "/sources/merchants/path", file: "hatchmark.yaml" },
    ]);
    expect([...(project?.missingData ?? [])]).toEqual(["merchants"]);
    expect(project?.columns.get("orders")).toEqual(["amount", "region, US"]);
  });

  it("reads a header-only CSV with no trailing line break as complete", async () => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml({
        ...CONFIG,
        sources: { orders: { type: "csv", path: "data/orders.csv" } },
      }),
      "data/orders.csv": "a,b",
    });
    const { project } = await loadProject(nodeProjectHost(root));
    expect(project?.columns.get("orders")).toEqual(["a", "b"]);
  });

  it("falls back to the configured directories when the config is invalid", async () => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml({ ...CONFIG, metricsDir: "defs", locale: 1, sources: {} }),
      "defs/orders.yaml": toYaml(METRICS.orders),
    });
    const { project } = await loadProject(nodeProjectHost(root));
    expect(project?.config.spec).toBeUndefined();
    expect([...(project?.metrics.keys() ?? [])]).toEqual(["orders"]);
  });
});

describe("source paths with glob characters", () => {
  it.each([
    ["*", "data/orders*.csv", "data/orders_.csv"],
    ["?", "data/orders?.csv", "data/orders_.csv"],
    ["[", "data/orders[1].csv", "data/orders_1_.csv"],
  ])("rejects %s with HM2016 at the path, even when the file exists", async (_, file, renamed) => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml({
        ...CONFIG,
        sources: { orders: { type: "csv", path: file } },
      }),
      [file]: "amount\n1\n",
      "data/orders1.csv": "amount\n2\n",
    });
    const { project, diagnostics } = await loadProject(nodeProjectHost(root));
    if (project === undefined) throw new Error("no project");
    expect(diagnostics).toEqual([]);
    expect(project.columns.has("orders")).toBe(false);
    const found = checkReferences(project).filter((d) => d.code === "HM2016");
    expect(found).toMatchObject([
      {
        severity: "error",
        file: "hatchmark.yaml",
        pointer: "/sources/orders/path",
        fix: { applicability: "unsafe", text: renamed },
      },
    ]);
    const fixed = fromYaml(applyFix(project.config.document.text, found[0]?.fix));
    expect(fixed.sources.orders.path).toBe(renamed);
  });
});

describe("loadProject folders", () => {
  const report = (title: string) => `---\ntitle: ${title}\n---\n\nNotes.\n`;

  it("names dashboards and reports in folders by their path, and skips hidden folders", async () => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml(CONFIG),
      "metrics/revenue.yaml": toYaml(METRICS.revenue),
      "metrics/nested/orders.yaml": toYaml(METRICS.orders),
      "dashboards/sales.yaml": toYaml(DASHBOARD),
      "dashboards/finance/close.yaml": toYaml(DASHBOARD),
      "dashboards/finance/emea/close.yaml": toYaml(DASHBOARD),
      "dashboards/.drafts/scratch.yaml": toYaml(DASHBOARD),
      "dashboards/finance/notes.txt": "ignored",
      "reports/2026-10.md": report("October"),
      "reports/board/2026-q3.md": report("Q3 board"),
    });
    const { project, diagnostics } = await loadProject(nodeProjectHost(root));
    if (project === undefined) throw new Error("no project");
    expect([...project.dashboards.keys()].sort()).toEqual([
      "2026-10",
      "board/2026-q3",
      "finance/close",
      "finance/emea/close",
      "sales",
    ]);
    expect(project.dashboards.get("finance/emea/close")?.file).toBe(
      "dashboards/finance/emea/close.yaml",
    );
    expect(project.dashboards.get("board/2026-q3")).toMatchObject({
      file: "reports/board/2026-q3.md",
      report: { breaks: [] },
    });
    expect([...project.metrics.keys()]).toEqual(["revenue"]);
    expect(parseDiagnostics(project).filter((d) => d.code === "HM1004")).toEqual([]);
    expect(diagnostics.filter((d) => d.code === "HM1004")).toEqual([]);
  });

  it("reports a folder whose name is not a page name, a leftover .json in a folder, and a report that takes a dashboard's path", async () => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml(CONFIG),
      "dashboards/Finance/close.yaml": toYaml(DASHBOARD),
      "dashboards/ops/daily.json": "{}",
      "dashboards/ops/weekly.yaml": toYaml(DASHBOARD),
      "reports/ops/weekly.md": report("Weekly"),
    });
    const { project, diagnostics } = await loadProject(nodeProjectHost(root));
    if (project === undefined) throw new Error("no project");
    expect(parseDiagnostics(project)).toMatchObject([
      {
        code: "HM1004",
        file: "dashboards/Finance/close.yaml",
        message: 'invalid dashboard file name "Finance/close.yaml"',
        help: "dashboard and folder names are lowercase letters, digits, _ and -, such as finance/sales-overview.yaml",
      },
    ]);
    expect(diagnostics.filter((d) => d.code !== "HM2010")).toMatchObject([
      { code: "HM1007", file: "dashboards/ops/daily.json" },
      {
        code: "HM1004",
        file: "reports/ops/weekly.md",
        message: 'report "ops/weekly" has the name of the dashboard in dashboards/ops/weekly.yaml',
      },
    ]);
  });

  it("reports pages in the folders whose URLs the server answers itself", async () => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml(CONFIG),
      "dashboards/api/v1/sales.yaml": toYaml(DASHBOARD),
      "dashboards/api/v2/sales.yaml": toYaml(DASHBOARD),
      "dashboards/api.yaml": toYaml(DASHBOARD),
      "reports/embed/v1.md": report("Embed"),
    });
    const { project } = await loadProject(nodeProjectHost(root));
    if (project === undefined) throw new Error("no project");
    expect(
      parseDiagnostics(project)
        .filter((d) => d.code === "HM1004")
        .map((d) => d.file),
    ).toEqual(["dashboards/api/v1/sales.yaml", "reports/embed/v1.md"]);
    expect([API_PATH, EMBED_PATH]).toEqual(RESERVED_PAGE_FOLDERS.map((folder) => `/${folder}`));
  });

  it("reads only the top directory when the host lists no folders", async () => {
    const files: Record<string, string> = {
      "hatchmark.yaml": toYaml(CONFIG),
      "dashboards/sales.yaml": toYaml(DASHBOARD),
      "dashboards/finance/close.yaml": toYaml(DASHBOARD),
    };
    const { project } = await loadProject({
      label: "/project",
      readText: async (file) => files[file],
      listFiles: async (dir) =>
        Object.keys(files)
          .filter((f) => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes("/"))
          .map((f) => f.slice(dir.length + 1)),
      isFile: async (file) => Object.hasOwn(files, file),
      readHead: async () => undefined,
    });
    expect([...(project?.dashboards.keys() ?? [])]).toEqual(["sales"]);
  });

  it("does not walk the project when dashboards sit at its root", async () => {
    const root = await tempProject({
      "hatchmark.yaml": toYaml({ ...CONFIG, dashboardsDir: "." }),
      "sales.yaml": toYaml(DASHBOARD),
      "metrics/revenue.yaml": toYaml(METRICS.revenue),
    });
    const { project } = await loadProject(nodeProjectHost(root));
    const names = [...(project?.dashboards.keys() ?? [])];
    expect(names).toContain("sales");
    expect(names.filter((n) => n.includes("/"))).toEqual([]);
  });
});
