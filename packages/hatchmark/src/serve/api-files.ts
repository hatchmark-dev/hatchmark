import type { PageData } from "../compiler/page-state.js";
import { blockId, leafBlocks, type PaletteName, type Project } from "../spec/index.js";

/** Where a serve build keeps what its pages embed, for the API to answer from. */
export const API_DIR = "_hatchmark/api";
export const API_INDEX = `${API_DIR}/dashboards.json`;
export const apiDashboardFile = (name: string) => `${API_DIR}/dashboards/${name}.json`;
export const API_TYPES = `${API_DIR}/types.d.ts`;

export interface ApiIndex {
  palette: PaletteName;
  dashboards: { name: string; title: string; description?: string }[];
}

export interface ApiDashboard extends PageData {
  /** Blocks whose id comes from their position, because the spec gives them none. */
  positional: string[];
}

/** The API's files for a build's pages: the objects the pages embed, unchanged. */
export function apiFiles(project: Project, pages: readonly PageData[]): Map<string, string> {
  const index: ApiIndex = {
    palette: project.config.spec?.palette ?? "bluebell",
    dashboards: pages.map(({ data }) => ({
      name: data.name,
      title: data.title,
      ...(data.description === undefined ? {} : { description: data.description }),
    })),
  };
  const files = new Map([[API_INDEX, JSON.stringify(index)]]);
  for (const page of pages) {
    const spec = project.dashboards.get(page.data.name)?.spec;
    const positional = leafBlocks(spec?.blocks ?? []).flatMap(({ block, index: i }) =>
      block.id === undefined ? [blockId(block, i)] : [],
    );
    const dashboard: ApiDashboard = { ...page, positional };
    files.set(apiDashboardFile(page.data.name), JSON.stringify(dashboard));
  }
  files.set(API_TYPES, apiTypes(project, pages));
  return files;
}

const PERIOD_PARAM = "period";
const CUSTOM_RANGE = `\`\${string}..\${string}\``;
const literal = (value: string) => JSON.stringify(value);
const union = (values: readonly string[]) =>
  values.length === 0 ? "never" : [...new Set(values)].map(literal).join(" | ");

/**
 * The build's blocks and filters as TypeScript, augmenting @hatchmark/elements' Register so a
 * block name, period or filter the build doesn't have fails to compile. Select values are string,
 * since data decides them and a type that changed with every build would break compilation.
 */
export function apiTypes(project: Project, pages: readonly PageData[]): string {
  const blocks = pages.flatMap(({ data }) => {
    const spec = project.dashboards.get(data.name);
    const positional = new Set(
      leafBlocks(spec?.spec?.blocks ?? []).flatMap(({ block, index: i }) =>
        block.id === undefined ? [blockId(block, i)] : [],
      ),
    );
    const periodFilter = data.periodFilter;
    const presets = periodFilter?.options.map((o) => o.key) ?? [];
    const keys = [
      ...(presets.length > 0 ? [union(presets)] : []),
      ...(periodFilter?.custom ? [CUSTOM_RANGE] : []),
    ];
    const period =
      periodFilter?.id !== PERIOD_PARAM
        ? "never"
        : [...keys, ...(periodFilter.custom ? ["{ start: string; end: string }"] : [])].join(
            " | ",
          ) || "never";
    const filters = [
      ...(periodFilter && periodFilter.id !== PERIOD_PARAM
        ? [`${literal(periodFilter.id)}?: ${keys.join(" | ") || "never"}`]
        : []),
      ...(data.grainFilter
        ? [`${literal(data.grainFilter.id)}?: ${union(data.grainFilter.options.map((o) => o.key))}`]
        : []),
      ...(data.segmentFilter ? [`${literal(data.segmentFilter.id)}?: string`] : []),
      ...(data.selectFilters ?? []).map(
        (f) => `${literal(f.id)}?: ${f.multiple ? "string | readonly string[]" : "string"}`,
      ),
    ];
    return data.blocks.map((block) => {
      const lines = [
        `        kind: ${literal(block.type)};`,
        `        height: ${literal(block.height ?? "default")};`,
        `        period: ${period};`,
        `        filters: ${filters.length === 0 ? "Record<string, never>" : `{ ${filters.join("; ")} }`};`,
      ];
      const deprecated = positional.has(block.id)
        ? [
            `      /** @deprecated Positional id; it changes when blocks move. Set id: on this block in ${(spec?.file ?? `dashboards/${data.name}.yaml`).replaceAll("*/", "*\\/")}. */`,
          ]
        : [];
      return [
        ...deprecated,
        `      ${literal(`${data.name}.${block.id}`)}: {`,
        ...lines,
        "      };",
      ].join("\n");
    });
  });
  return [
    'declare module "@hatchmark/elements" {',
    "  interface Register {",
    "    blocks: {",
    ...blocks,
    "    };",
    "  }",
    "}",
    "",
    "export {};",
    "",
  ].join("\n");
}
