import { stat } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { planDashboard, projectColumns } from "../compiler/index.js";
import type { Diagnostic } from "../diagnostics/index.js";
import { createHatchmarkServer, type McpHost, type McpSession } from "../mcp/index.js";
import { answerQuery, type MetricQuery, queryDashboard } from "../query/index.js";
import {
  blockId,
  type DatabaseSchema,
  type DatabaseSource,
  dashboardDependencies,
  filterTables,
  isDatabaseSource,
  leafBlocks,
  loadProject,
  metricDeps,
  type Project,
  type ProjectHost,
  type Source,
  sourcePathErrors,
  sourceTables,
} from "../spec/index.js";
import { createCachedExecutor } from "./cache.js";
import { columnValues, openDataSession } from "./data.js";
import { createDatabaseStore, createSchemaMemo } from "./database.js";
import { createDuckDbExecutor, openStagedSources } from "./duckdb.js";
import { nodeProjectHost, projectPath } from "./host.js";
import { SourceRefused } from "./inside.js";
import type { StagedSources } from "./staged.js";

interface Input {
  seen: string;
  now(): Promise<string>;
}

interface Loaded {
  project?: Project;
  diagnostics: Diagnostic[];
  inputs: Input[];
  schemas: string[];
}

const stampOf = (file: string): Promise<string> =>
  stat(file).then(
    (s) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`,
    () => "missing",
  );

function recording(root: string, host: ProjectHost): { host: ProjectHost; inputs: Input[] } {
  const inputs: Input[] = [];
  const value =
    <A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const result = await read(...args);
      inputs.push({
        seen: JSON.stringify(result) ?? "",
        now: async () => JSON.stringify(await read(...args)) ?? "",
      });
      return result;
    };
  const stamped =
    <A extends [string, ...unknown[]], R>(read: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const now = () => stampOf(projectPath(root, args[0]));
      inputs.push({ seen: await now(), now });
      return read(...args);
    };
  const out: ProjectHost = {
    ...host,
    readText: value(host.readText.bind(host)),
    listFiles: value(host.listFiles.bind(host)),
    isFile: value(host.isFile.bind(host)),
    readHead: stamped(host.readHead.bind(host)),
  };
  if (host.listDirs) out.listDirs = value(host.listDirs.bind(host));
  if (host.listNames) out.listNames = value(host.listNames.bind(host));
  if (host.leavesProject) out.leavesProject = value(host.leavesProject.bind(host));
  if (host.notRegularFile) out.notRegularFile = value(host.notRegularFile.bind(host));
  if (host.readAsset) out.readAsset = stamped(host.readAsset.bind(host));
  if (host.columns) out.columns = stamped(host.columns.bind(host));
  if (host.columnTypes) out.columnTypes = stamped(host.columnTypes.bind(host));
  if (host.regionValues) out.regionValues = stamped(host.regionValues.bind(host));
  const variableSet = host.variableSet?.bind(host);
  if (variableSet) {
    out.variableSet = (name) => {
      const set = variableSet(name);
      inputs.push({ seen: String(set), now: async () => String(variableSet(name)) });
      return set;
    };
  }
  return { host: out, inputs };
}

async function unchanged(inputs: readonly Input[]): Promise<boolean> {
  const now = await Promise.all(inputs.map((input) => input.now()));
  return now.every((value, i) => value === inputs[i]?.seen);
}

function querySources(project: Project, query: MetricQuery): string[] {
  const out = new Set<string>(filterTables(query.filters ?? []));
  const metrics = new Set<string>();
  const segments = new Set<string>(query.segments ?? []);
  const visit = (name: string): void => {
    if (metrics.has(name)) return;
    metrics.add(name);
    const spec = project.metrics.get(name)?.spec;
    if (spec === undefined) return;
    if (spec.type === "aggregate" || spec.type === "sql") {
      out.add(spec.table);
      for (const table of filterTables(spec.filters ?? [])) out.add(table);
      for (const segment of spec.segments ?? []) segments.add(segment);
    }
    for (const dep of metricDeps(spec)) visit(dep);
  };
  for (const name of query.metrics ?? []) visit(name);
  const dashboard =
    query.dashboard === undefined ? undefined : project.dashboards.get(query.dashboard);
  if (query.dashboard !== undefined && dashboard !== undefined) {
    const chosen = leafBlocks(dashboard.spec?.blocks ?? []).find(
      (p) => blockId(p.block, p.index) === query.block,
    );
    if (chosen !== undefined && dashboard.spec !== undefined) {
      const only = { ...dashboard, spec: { ...dashboard.spec, blocks: [chosen.block] } };
      const scoped = { ...project, dashboards: new Map([[query.dashboard, only]]) };
      const depends = dashboardDependencies(scoped, query.dashboard);
      for (const source of depends.sources) out.add(source);
      for (const name of depends.metrics) visit(name);
      for (const segment of depends.segments) segments.add(segment);
    }
    const control = dashboard.spec?.filters?.find((f) => f.type === "segment");
    const replaced =
      control?.type === "segment" &&
      query.segments !== undefined &&
      query.segments.every((s) => control.segments.includes(s));
    if (control?.type === "segment" && !replaced) {
      for (const segment of control.default ?? []) segments.add(segment);
    }
    for (const h of planDashboard(project, query.dashboard).plan?.horizons ?? []) {
      if (h.votes) out.add(h.source);
    }
  }
  for (const segment of segments) {
    for (const table of filterTables(project.segments.get(segment)?.spec?.filters ?? [])) {
      out.add(table);
    }
  }
  const built = queryDashboard(project, query).project;
  for (const source of built === undefined ? [] : Object.keys(projectColumns(built))) {
    out.add(source);
  }
  const sources = project.config.spec?.sources ?? {};
  return [...out].flatMap((name) => sourceTables(sources, name));
}

/**
 * Serves the project at root to MCP tool calls, one at a time, against read-only sources and the
 * build cache. The project is read once and read again only when a file it read changes. Database
 * sources are described only when a tool reads them, once per server unless a copy finds their
 * columns changed; tools that list the project's files never connect to a database.
 */
export function nodeMcpHost(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): McpHost {
  let queue: Promise<unknown> = Promise.resolve();
  let staged: Promise<StagedSources> | undefined;
  const schemas = createSchemaMemo();
  const loads = new Map<string, Loaded>();
  const run = async <T>(use: (session: McpSession) => Promise<T>): Promise<T> => {
    const changed = schemas.changed;
    const result = await once(use);
    return schemas.changed === changed ? result : once(use);
  };
  const once = async <T>(use: (session: McpSession) => Promise<T>): Promise<T> => {
    const kept = new Map(schemas.entries);
    const databases = createDatabaseStore({ root, env, readOnly: true, schemas });
    try {
      const described = new Map<string, Promise<DatabaseSchema>>();
      const describe = (name: string, source: DatabaseSource): Promise<DatabaseSchema> => {
        let found = described.get(name);
        if (found === undefined) {
          found = databases.describe(name, source);
          found.catch(() => undefined);
          described.set(name, found);
        }
        return found;
      };
      const host: ProjectHost = { ...nodeProjectHost(root, env, databases), database: describe };
      const schemasOf = (sources: Record<string, Source>, wanted: readonly string[]) =>
        Promise.all(
          wanted.map((name) =>
            describe(name, sources[name] as DatabaseSource).then(
              (schema) => JSON.stringify(schema),
              (error: unknown) => JSON.stringify({ error: String(error) }),
            ),
          ),
        );
      const load = async (
        wanted: readonly string[],
        sources: Record<string, Source>,
      ): Promise<Loaded> => {
        const key = wanted.join("\n");
        const known = loads.get(key);
        if (known !== undefined) {
          if (!(await unchanged(known.inputs))) loads.clear();
          else if ((await schemasOf(sources, wanted)).join("\n") === known.schemas.join("\n"))
            return known;
        }
        const recorded = recording(root, host);
        const { project, diagnostics } = await loadProject(recorded.host, {
          axisSchemas: false,
          databases: new Set(wanted),
        });
        const loaded: Loaded = {
          ...(project !== undefined ? { project } : {}),
          diagnostics,
          inputs: recorded.inputs,
          schemas: await schemasOf(sources, wanted),
        };
        loads.set(key, loaded);
        return loaded;
      };
      const base = await load([], {});
      const project = base.project;
      const config = project?.config.spec;
      for (const name of schemas.entries.keys()) {
        if (!isDatabaseSource(config?.sources[name])) schemas.entries.delete(name);
      }
      const reading = (names: Iterable<string>): Promise<Loaded> => {
        const sources = config?.sources ?? {};
        const wanted = [...new Set(names)].filter((n) => isDatabaseSource(sources[n])).sort();
        return wanted.length === 0 ? Promise.resolve(base) : load(wanted, sources);
      };
      const copies = () => {
        if (config === undefined) throw new Error("no project");
        staged ??= openStagedSources({ config, state: databases.state });
        return staged;
      };
      return await use({
        ...(project !== undefined ? { project } : {}),
        diagnostics: base.diagnostics,
        sources: async (names) => (await reading(names)).project ?? (project as Project),
        answer: async (query) => {
          if (project === undefined || config === undefined)
            return { diagnostics: base.diagnostics };
          let read = new Set<string>();
          let current: Loaded = base;
          for (;;) {
            const now = current.project ?? project;
            const next = new Set([...read, ...querySources(now, query)]);
            if (next.size === read.size) break;
            read = next;
            current = await reading(read);
          }
          const answering = current.project;
          if (answering === undefined) return { diagnostics: current.diagnostics };
          const built = queryDashboard(answering, query).project;
          databases.project(projectColumns(answering, ...(built === undefined ? [] : [built])));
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
            const answered = await answerQuery(answering, query, executor, new Date());
            if (answered.diagnostics.some((d) => d.severity === "error")) {
              for (const name of read) {
                const entry = schemas.entries.get(name);
                if (entry === undefined || entry !== kept.get(name)) continue;
                schemas.entries.delete(name);
                schemas.changed++;
              }
            }
            return answered;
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
      loads.clear();
      schemas.entries.clear();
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
