import type { Readable, Writable } from "node:stream";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { projectColumns } from "../compiler/index.js";
import { createHatchmarkServer, type McpHost, type McpSession } from "../mcp/index.js";
import { answerQuery, queryDashboard } from "../query/index.js";
import { loadProject, sourcePathErrors } from "../spec/index.js";
import { createCachedExecutor } from "./cache.js";
import { columnValues, openDataSession } from "./data.js";
import { createDatabaseStore } from "./database.js";
import { createDuckDbExecutor, openStagedSources } from "./duckdb.js";
import { nodeProjectHost } from "./host.js";
import { SourceRefused } from "./inside.js";
import type { StagedSources } from "./staged.js";

/**
 * Serves the project at root to MCP tool calls. Each call reloads the project, so an edit shows up
 * on the next call, and calls run one at a time against read-only sources and the build cache.
 */
export function nodeMcpHost(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): McpHost {
  let queue: Promise<unknown> = Promise.resolve();
  let staged: Promise<StagedSources> | undefined;
  const run = async <T>(use: (session: McpSession) => Promise<T>): Promise<T> => {
    const databases = createDatabaseStore({ root, env, readOnly: true });
    try {
      const { project, diagnostics } = await loadProject(nodeProjectHost(root, env, databases), {
        axisSchemas: false,
      });
      const config = project?.config.spec;
      const copies = () => {
        if (config === undefined) throw new Error("no project");
        staged ??= openStagedSources({ config, state: databases.state });
        return staged;
      };
      return await use({
        ...(project !== undefined ? { project } : {}),
        diagnostics,
        answer: async (query) => {
          if (project === undefined || config === undefined) return { diagnostics };
          const built = queryDashboard(project, query).project;
          databases.project(projectColumns(project, ...(built === undefined ? [] : [built])));
          const executor = await createCachedExecutor({
            root,
            config,
            createInner: async (at, _, state, snapshot) =>
              createDuckDbExecutor({
                root: at,
                config,
                databases,
                state,
                snapshot,
                staged: await copies(),
              }),
            readOnly: true,
            databases,
          });
          try {
            return await answerQuery(project, query, executor, new Date());
          } finally {
            await executor.close();
          }
        },
        values: async (source, columns, limit) => {
          if (project === undefined || config === undefined) throw new Error("no project");
          const [refused] = sourcePathErrors(project, [source]);
          if (refused !== undefined) {
            throw new SourceRefused(
              refused.code as SourceRefused["code"],
              refused.message,
              refused.help ?? "",
            );
          }
          const shared = await copies();
          return columnValues(() => openDataSession({ root, config, databases, staged: shared }))(
            source,
            columns,
            limit,
          );
        },
      });
    } finally {
      await databases.close();
    }
  };
  return {
    session<T>(use: (session: McpSession) => Promise<T>, signal?: AbortSignal): Promise<T> {
      const next = queue.then(() => {
        signal?.throwIfAborted();
        return run(use);
      });
      queue = next.catch(() => undefined);
      return next;
    },
    async close() {
      await queue;
      await (await staged)?.close();
      staged = undefined;
    },
  };
}

/**
 * Runs the MCP server over stdin and stdout until stdin closes. The SDK's stdio entry negotiates the
 * protocol revision, so 2026-07-28 clients and 2025-era clients that open with initialize both work.
 */
export async function serveMcp(host: McpHost, stdin?: Readable, stdout?: Writable): Promise<void> {
  const input = stdin ?? process.stdin;
  const ended = new Promise<void>((resolve) => {
    input.once("end", resolve);
  });
  const handle = serveStdio(() => createHatchmarkServer(host), {
    transport: new StdioServerTransport(input, stdout),
  });
  await ended;
  await handle.close();
  await host.close?.();
}
