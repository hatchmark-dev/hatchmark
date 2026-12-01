import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiTypes } from "../../hatchmark/src/serve/api-files.js";
import { removeProjects } from "../../hatchmark/test/node/fixture.js";
import { apiDashboards, serveBuild } from "../../hatchmark/test/serve/built.js";
import { filteredExample } from "../../hatchmark/test/serve/page-state-fixture.js";
import { toYaml } from "../../hatchmark/test/yaml.js";

const DIR = path.join(import.meta.dirname, ".types-check");
const ROOT = path.join(import.meta.dirname, "../../..");
const TSC = path.join(ROOT, "node_modules/.bin/tsc");
const run = promisify(execFile);
const output = (error: { stdout?: string; stderr?: string }) => ({
  stdout: error.stdout ?? "",
  stderr: error.stderr ?? "",
});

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
declare const grain: "month" | undefined;
export const maybe = fetchBlock("api.revenue", { filters: { grain } });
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
  const result = await run(TSC, ["-p", path.join(dir, "tsconfig.json")]).catch(output);
  return `${result.stdout}${result.stderr}`;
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

const apps: string[] = [];

/** An app that installs only @hatchmark/react from its packed tarball, laid out as pnpm does. */
async function pnpmApp(): Promise<string> {
  const app = await mkdtemp(path.join(tmpdir(), "hatchmark-pnpm-app-"));
  apps.push(app);
  const packs = path.join(app, "packs");
  const store = path.join(app, "node_modules", ".pnpm", "react", "node_modules");
  await mkdir(packs, { recursive: true });
  for (const name of ["elements", "react"]) {
    await run("pnpm", ["pack", "--pack-destination", packs], {
      cwd: path.join(ROOT, "packages", name),
    });
    const tarball = (await readdir(packs)).find((f) => f.startsWith(`hatchmark-${name}-`));
    const into = path.join(store, "@hatchmark", name);
    await mkdir(into, { recursive: true });
    await run("tar", [
      "-xzf",
      path.join(packs, tarball as string),
      "-C",
      into,
      "--strip-components=1",
    ]);
  }
  await mkdir(path.join(app, "node_modules", "@hatchmark"), { recursive: true });
  await mkdir(path.join(app, "node_modules", "@types"), { recursive: true });
  await symlink(
    path.join(store, "@hatchmark", "react"),
    path.join(app, "node_modules", "@hatchmark", "react"),
    "dir",
  );
  await mkdir(path.join(store, "@types"), { recursive: true });
  for (const dependency of ["react", "@types/react"]) {
    const installed = await realpath(
      path.join(ROOT, "packages", "react", "node_modules", dependency),
    );
    await symlink(installed, path.join(app, "node_modules", dependency), "dir");
    await symlink(installed, path.join(store, dependency), "dir");
  }
  return app;
}

afterAll(async () => {
  await rm(DIR, { recursive: true, force: true });
  for (const app of apps) await rm(app, { recursive: true, force: true });
  await removeProjects();
});

describe("the types a serve build writes", () => {
  it("name every block with its dashboard's periods and filters, and mark positional ids", () => {
    expect(types).toMatch(/^declare global \{\n {2}interface HatchmarkRegister \{/);
    expect(types).toMatch(/"api\.revenue": \{\s+kind: "kpi";/);
    expect(types).toContain(
      `period: "last_30_days" | "year_to_date" | "last_complete_month" | \`\${string}..\${string}\` | { start: string; end: string };`,
    );
    expect(types).toContain(
      'filters: { "grain"?: "week:sunday" | "month" | undefined; "segments"?: string | undefined; "channel"?: string | readonly string[] | undefined };',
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

  it("type an app that installs only @hatchmark/react, laid out as pnpm does", async () => {
    const app = await pnpmApp();
    await writeFile(path.join(app, "hatchmark.d.ts"), types);
    await writeFile(path.join(app, "app.tsx"), APP);
    await writeFile(
      path.join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          module: "esnext",
          moduleResolution: "bundler",
          lib: ["es2023", "dom", "dom.iterable"],
          jsx: "react-jsx",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: [],
        },
        files: ["app.tsx", "hatchmark.d.ts"],
      }),
    );
    const result = await run(TSC, ["-p", path.join(app, "tsconfig.json")]).catch(output);
    expect(`${result.stdout}${result.stderr}`).toBe("");
    await expect(readdir(path.join(app, "node_modules", "@hatchmark"))).resolves.toEqual(["react"]);
  }, 180_000);

  it("make a block name, period or filter the build doesn't have fail to compile", async () => {
    expect(await compile("app", { "types.d.ts": types, "app.tsx": APP })).toBe("");
  }, 120_000);
});
