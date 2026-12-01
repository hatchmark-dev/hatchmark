import type { PageData } from "../compiler/page-state.js";
import { blockId, leafBlocks, type PaletteName, type Project } from "../spec/index.js";

/** Where a serve build keeps what its pages embed, for the API to answer from. */
export const API_DIR = "_hatchmark/api";
export const API_INDEX = `${API_DIR}/dashboards.json`;
export const apiDashboardFile = (name: string) => `${API_DIR}/dashboards/${name}.json`;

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
  return files;
}
