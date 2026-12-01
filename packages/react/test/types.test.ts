import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiTypes } from "../../hatchmark/src/serve/api-files.js";
import { removeProjects } from "../../hatchmark/test/node/fixture.js";
import { apiDashboards, serveBuild } from "../../hatchmark/test/serve/built.js";
import { filteredExample } from "../../hatchmark/test/serve/page-state-fixture.js";
import { toYaml } from "../../hatchmark/test/yaml.js";

const DIR = path.join(import.meta.dirname, ".types-check");
const TSC = path.join(import.meta.dirname, "../../../node_modules/.bin/tsc");

const APP = `import { HatchmarkChart, useHatchmarkBlock } from "@hatchmark/react";
import { fetchBlock } from "@hatchmark/react/server";

export function App() {
  useHatchmarkBlock("api.revenue", { period: "year_to_date", filters: { channel: ["Web"] } });
  // @ts-expect-error a preset the dashboard doesn't offer
  useHatchmarkBlock("api.revenue", { period: "last_90_days" });
  return (
    <>
      <HatchmarkChart block="api.revenue" period="last_30_days" filters={{ grain: "month", segments: "big" }} />
      <HatchmarkChart block="api.revenue" period={{ start: "2026-01-01", end: "2026-01-31" }} />
      <HatchmarkChart block="plain.kpi_0" />
      <HatchmarkChart block="ranged.revenue" filters={{ range: "last_30_days" }} />
      {/* @ts-expect-error the element sends period, which this dashboard's period filter doesn't read */}
      <HatchmarkChart block="ranged.revenue" period="last_30_days" />
      {/* @ts-expect-error a block the build doesn't have */}
      <HatchmarkChart block="api.revenu" />
      {/* @ts-expect-error a grain the filter doesn't offer */}
      <HatchmarkChart block="api.revenue" filters={{ grain: "day" }} />
      {/* @ts-expect-error a filter the dashboard doesn't have */}
      <HatchmarkChart block="api.revenue" filters={{ region: "West" }} />
      {/* @ts-expect-error a dashboard without a period filter */}
      <HatchmarkChart block="plain.kpi_0" period="year_to_date" />
      {/* @ts-expect-error a single-value select */}
      <HatchmarkChart block="plain.kpi_0" filters={{ channel: "Web" }} />
    </>
  );
}

export const served = fetchBlock("api.by_category", { filters: { channel: "Web" } });
// @ts-expect-error a block the build doesn't have
export const missing = fetchBlock("api.nope");

const element = document.createElement("hatchmark-chart");
element.block = "api.revenue";
// @ts-expect-error a block the build doesn't have
element.block = "api.nope";
`;

let types = "";
let out = "";

async function compile(name: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(DIR, name);
  await mkdir(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(dir, file), text);
  await writeFile(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: "../../../../../tsconfig.base.json",
      compilerOptions: {
        noEmit: true,
        lib: ["es2023", "dom", "dom.iterable"],
        jsx: "react-jsx",
        types: [],
        rootDir: "../../../..",
      },
      files: Object.keys(files),
    }),
  );
  const run = await promisify(execFile)(TSC, ["-p", path.join(dir, "tsconfig.json")]).catch(
    (error: { stdout?: string; stderr?: string }) => ({
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    }),
  );
  return `${run.stdout}${run.stderr}`;
}

beforeAll(async () => {
  const root = await filteredExample();
  await writeFile(
    path.join(root, "dashboards", "plain.yaml"),
    toYaml({
      title: "Plain",
      period: { asOf: "latest_data", range: "year_to_date", compare: "none" },
      blocks: [{ type: "kpi", metric: "revenue" }],
    }),
  );
  await writeFile(
    path.join(root, "dashboards", "ranged.yaml"),
    toYaml({
      title: "Ranged",
      period: { asOf: "latest_data", range: "year_to_date", compare: "none" },
      filters: [
        {
          type: "period",
          id: "range",
          options: ["year_to_date", { last: 30, unit: "day" }],
          default: "year_to_date",
        },
      ],
      blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }],
    }),
  );
  out = await serveBuild(root);
  types = await readFile(path.join(out, "_hatchmark", "api", "types.d.ts"), "utf8");
}, 180_000);

afterAll(async () => {
  await rm(DIR, { recursive: true, force: true });
  await removeProjects();
});

describe("the types a serve build writes", () => {
  it("name every block with its dashboard's periods and filters, and mark positional ids", () => {
    expect(types).toContain('declare module "@hatchmark/elements"');
    expect(types).toMatch(/"api\.revenue": \{\s+kind: "kpi";/);
    expect(types).toContain(
      `period: "last_30_days" | "year_to_date" | "last_complete_month" | \`\${string}..\${string}\` | { start: string; end: string };`,
    );
    expect(types).toContain(
      'filters: { "grain"?: "week:sunday" | "month"; "segments"?: string; "channel"?: string | readonly string[] };',
    );
    expect(types).toMatch(
      /@deprecated Positional id[^\n]*dashboards\/plain\.yaml[^\n]*\n\s+"plain\.kpi_0"/,
    );
    expect(types).toMatch(
      /"plain\.kpi_0": \{[^}]*period: never;\s+filters: Record<string, never>;/,
    );
    expect(types).toMatch(
      /"ranged\.revenue": \{[^}]*period: never;\s+filters: \{ "range"\?: "year_to_date" \| "last_30_days"/,
    );
  });

  it("keep a dashboard file's path from ending the comment that names it", async () => {
    const { pages } = await apiDashboards(out);
    const plain = pages.find((p) => p.data.name === "plain");
    if (plain === undefined) throw new Error("no plain dashboard");
    const project = {
      config: {},
      dashboards: new Map([
        [
          "plain",
          { file: "ev*/il/plain.yaml", spec: { blocks: [{ type: "kpi", metric: "revenue" }] } },
        ],
      ]),
    };
    const text = apiTypes(project as never, [plain]);
    expect(text).toContain("ev*\\/il/plain.yaml");
    expect(await compile("escaped", { "types.d.ts": text })).toBe("");
  });

  it("make a block name, period or filter the build doesn't have fail to compile", async () => {
    expect(await compile("app", { "types.d.ts": types, "app.tsx": APP })).toBe("");
  }, 120_000);
});
