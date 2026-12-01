import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeProjects } from "../../hatchmark/test/node/fixture.js";
import { serveBuild } from "../../hatchmark/test/serve/built.js";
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
  const out = await serveBuild(root);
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
      'period: "last_30_days" | "year_to_date" | "last_complete_month" | { start: string; end: string };',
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
  });

  it("make a block name, period or filter the build doesn't have fail to compile", async () => {
    await mkdir(DIR, { recursive: true });
    await writeFile(path.join(DIR, "types.d.ts"), types);
    await writeFile(path.join(DIR, "app.tsx"), APP);
    await writeFile(
      path.join(DIR, "tsconfig.json"),
      JSON.stringify({
        extends: "../../../../tsconfig.base.json",
        compilerOptions: {
          noEmit: true,
          lib: ["es2023", "dom", "dom.iterable"],
          jsx: "react-jsx",
          types: [],
          rootDir: "../../..",
        },
        files: ["app.tsx", "types.d.ts"],
      }),
    );
    const run = await promisify(execFile)(TSC, ["-p", path.join(DIR, "tsconfig.json")]).catch(
      (error: { stdout?: string; stderr?: string }) => ({
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? "",
      }),
    );
    expect(`${run.stdout}${run.stderr}`).toBe("");
  }, 120_000);
});
