import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { projectColumns } from "../compiler/index.js";
import { createHatchmarkServer, type McpHost, type McpSession } from "../mcp/index.js";
import { answerQuery, queryDashboard } from "../query/index.js";
import { loadProject } from "../spec/index.js";
import { createCachedExecutor } from "./cache.js";
import { columnValues, openDataSession } from "./data.js";
import { createDatabaseStore } from "./database.js";
import { createDuckDbExecutor } from "./duckdb.js";
import { nodeProjectHost } from "./host.js";

/**
 * Serves the project at root to MCP tool calls. Each call reloads the project, so an edit shows up
 * on the next call, and calls run one at a time against read-only sources and the build cache.
 */
export function nodeMcpHost(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): McpHost {
  let queue: Promise<unknown> = Promise.resolve();
  const run = async <T>(use: (session: McpSession) => Promise<T>): Promise<T> => {
    const databases = createDatabaseStore({ root, env, readOnly: true });
    try {
      const { project, diagnostics } = await loadProject(nodeProjectHost(root, env, databases));
      const config = project?.config.spec;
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
            createInner: (at) => createDuckDbExecutor({ root: at, config, databases }),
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
          if (config === undefined) throw new Error("no project");
          return columnValues(() => openDataSession({ root, config, databases }))(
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
    session<T>(use: (session: McpSession) => Promise<T>): Promise<T> {
      const next = queue.then(() => run(use));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

/** Runs the MCP server over stdin and stdout until the client closes the connection. */
export async function serveStdio(
  host: McpHost,
  stdin?: Readable,
  stdout?: Writable,
): Promise<void> {
  const server = createHatchmarkServer(host);
  const transport = new StdioServerTransport(stdin, stdout);
  const closed = new Promise<void>((resolve) => {
    transport.onclose = resolve;
  });
  (stdin ?? process.stdin).once("end", () => {
    void transport.close();
  });
  await server.connect(transport);
  await closed;
}
