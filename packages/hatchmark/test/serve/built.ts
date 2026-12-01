import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../src/cli/commands/build.js";
import {
  API_INDEX,
  type ApiDashboard,
  type ApiIndex,
  apiDashboardFile,
} from "../../src/serve/api-files.js";

export const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));

/** Builds a project as hatchmark serve does, into a new temporary directory. */
export async function serveBuild(root: string): Promise<string> {
  const out = await mkdtemp(path.join(tmpdir(), "hatchmark-api-"));
  const result = await build(
    {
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
      quiet: true,
    },
    { out, freshness: true, cache: false },
  );
  if (result.exitCode !== 0) throw new Error(JSON.stringify(result.json));
  return out;
}

export async function apiDashboards(
  out: string,
): Promise<{ index: ApiIndex; pages: ApiDashboard[] }> {
  const read = async <T>(file: string): Promise<T> =>
    JSON.parse(await readFile(path.join(out, ...file.split("/")), "utf8"));
  const index = await read<ApiIndex>(API_INDEX);
  const pages = await Promise.all(
    index.dashboards.map((d) => read<ApiDashboard>(apiDashboardFile(d.name))),
  );
  return { index, pages };
}
