import type { z } from "zod";
import {
  type Diagnostic,
  docsCommand,
  isDiagnosticCode,
  parseYamlFile,
  type SpecDocument,
  type SpecNode,
} from "../diagnostics/index.js";
import {
  DASHBOARD_PATH_PATTERN,
  GLOB_CHARACTERS,
  hasColumn,
  IDENTIFIER_PATTERN,
  normalizePath,
  plainAggregate,
  reservedPageFolder,
} from "./common.js";
import {
  type DatabaseSource,
  type FileSource,
  isDatabaseSource,
  isRemotePath,
  isRemoteSource,
  PROJECT_DEFAULTS,
  type ProjectConfig,
  projectConfigSchema,
  type RemoteSource,
  type Source,
  sourceCompanions,
} from "./config.js";
import { type Dashboard, dashboardSchema, type ReportPdf, reportSchema } from "./dashboard.js";
import { KEYWORDS } from "./expr.js";
import {
  FAVICON_FILES,
  FAVICON_LIMIT,
  type FaviconFile,
  faviconProblem,
  looksLikeFavicon,
} from "./favicon.js";
import { dashboardDependencies } from "./graph.js";
import { type Metric, metricSchema } from "./metric.js";
import { REPORT_EXTENSION, readReport } from "./report.js";
import { type Segment, segmentSchema } from "./segment.js";
import { svgProblem } from "./svg.js";
import { leafBlocks } from "./units.js";
import { issuesToDiagnostics } from "./zod-diagnostics.js";

export const CONFIG_FILE = "hatchmark.yaml";
const SPEC_EXTENSION = ".yaml";
const UNREAD_EXTENSIONS = [".json", ".yml"] as const;
/** Root config files that are not read, each reported as HM1007 naming hatchmark.yaml. */
export const UNREAD_CONFIG_FILES = UNREAD_EXTENSIONS.map(
  (ext) => `${CONFIG_FILE.slice(0, -SPEC_EXTENSION.length)}${ext}`,
);

export type SpecKind = "project" | "metric" | "dashboard" | "segment";

interface SpecTypes {
  project: ProjectConfig;
  metric: Metric;
  dashboard: Dashboard;
  segment: Segment;
}

const schemas: { [K in SpecKind]: z.ZodType<SpecTypes[K]> } = {
  project: projectConfigSchema,
  metric: metricSchema,
  dashboard: dashboardSchema,
  segment: segmentSchema,
};

export const SPEC_SCHEMAS = schemas;

/** One parsed spec file. spec is set only when the file parsed and passed its schema. */
export interface SpecFile<K extends SpecKind = SpecKind> {
  kind: K;
  /**
   * Metric or dashboard name: the file name without .yaml. A dashboard or report in a folder under
   * its directory is named by its path, such as finance/close for dashboards/finance/close.yaml.
   */
  name: string;
  /** Project-relative path with forward slashes. */
  file: string;
  document: SpecDocument;
  spec?: SpecTypes[K];
  diagnostics: Diagnostic[];
  /** Set for a dashboard read from a Markdown report in reports/. */
  report?: ReportLayout;
}

export interface ReportLayout {
  /** Indices of the top-level blocks that start a new printed page. */
  breaks: number[];
  pdf?: ReportPdf;
}

export interface Project {
  config: SpecFile<"project">;
  metrics: Map<string, SpecFile<"metric">>;
  dashboards: Map<string, SpecFile<"dashboard">>;
  segments: Map<string, SpecFile<"segment">>;
  /** Source names whose data file is missing; filled by loadProject. */
  missingData: Set<string>;
  /**
   * Source names whose path leads outside the project once links are resolved
   * (ProjectHost.leavesProject); filled by loadProject, which reads nothing from them.
   */
  outsideData?: Set<string>;
  /**
   * Column names by source: CSV headers, and the columns of other files when the host can read
   * them (ProjectHost.columns). A source missing from the map has unknown columns.
   */
  columns: Map<string, string[]>;
  /**
   * Column names and DuckDB types of the sources an in_table or not_in_table filter compares, and of
   * the sources with a column a block groups by, when the host can read them
   * (ProjectHost.columnTypes). A source missing from the map has unknown types.
   */
  columnTypes: Map<string, { name: string; type: string }[]>;
  /** The schema of each database source whose columns the host could read (ProjectHost.database). */
  databases: Map<string, DatabaseSchema>;
  /**
   * The distinct values of the region column of each map block, by source then lowercased column,
   * when the host can read them (ProjectHost.regionValues). A missing entry has unknown values.
   */
  regionValues?: Map<string, Map<string, string[]>>;
  /** The SVG text of brand.logo, when it is set and readable; filled by loadProject. */
  logo?: string;
  /** The usable icon files next to hatchmark.yaml, in FAVICON_FILES order; filled by loadProject. */
  favicons?: { file: FaviconFile; bytes: Uint8Array }[];
  /**
   * Plan a filter for each category column a block groups by, so a built page can filter its other
   * blocks to the category a reader picks. Set by build and dev for the pages they write.
   */
  crossfilter?: true;
}

/**
 * Parses and validates one spec file from its text. Pure, so a dev server can re-run it for the
 * one file that changed and keep the rest of the project.
 */
export function parseSpecFile<K extends SpecKind>(
  kind: K,
  file: string,
  text: string,
  path?: string,
): SpecFile<K> {
  const base = path ?? file.slice(file.lastIndexOf("/") + 1);
  const name = base.endsWith(SPEC_EXTENSION) ? base.slice(0, -SPEC_EXTENSION.length) : base;
  const { document, diagnostics } = parseYamlFile(file, text);
  diagnostics.push(...commentedValues(document));
  const result: SpecFile<K> = { kind, name, file, document, diagnostics };
  if (kind !== "project") {
    const pattern = kind === "dashboard" ? DASHBOARD_PATH_PATTERN : IDENTIFIER_PATTERN;
    const keyword = kind === "metric" && KEYWORDS.has(name);
    if (!pattern.test(name) || keyword) {
      diagnostics.push({
        code: "HM1004",
        severity: "error",
        message: keyword
          ? `"${name}" is an expression keyword, so it cannot name a metric`
          : `invalid ${kind} file name "${base}"`,
        file,
        help: keyword
          ? `and, or, not and null are operators in expressions; rename the file, such as ${name}_count.yaml`
          : kind !== "dashboard"
            ? `${kind} names are lowercase snake_case, such as ${kind === "metric" ? "net_revenue" : "external_customers"}.yaml`
            : name.includes("/")
              ? "dashboard and folder names are lowercase letters, digits, _ and -, such as finance/sales-overview.yaml"
              : "dashboard names are lowercase letters, digits, _ and -, such as sales-overview.yaml",
        docs: docsCommand("HM1004"),
      });
    }
    if (kind === "dashboard") diagnostics.push(...reservedPage(name, file));
  }
  if (
    document.root === undefined ||
    diagnostics.some((d) => d.code === "HM1002" || d.code === "HM1006")
  )
    return result;
  const parsed = schemas[kind].safeParse(document.value);
  if (parsed.success) {
    if (!diagnostics.some((d) => d.severity === "error")) result.spec = parsed.data;
  } else {
    diagnostics.push(
      ...issuesToDiagnostics(parsed.error.issues, {
        root: schemas[kind],
        document,
        ...(kind === "project" ? { defaults: PROJECT_DEFAULTS } : {}),
      }),
    );
  }
  return result;
}

export const REPORTS_DIR = "reports";

function reservedPage(name: string, file: string): Diagnostic[] {
  const folder = reservedPageFolder(name);
  if (folder === undefined) return [];
  return [
    {
      code: "HM1004",
      severity: "error",
      message: `"${name}" is in the folder ${folder}, whose URLs the server keeps for its own endpoints`,
      file,
      help: `move the page out of ${folder}/, such as into another folder`,
      docs: docsCommand("HM1004"),
    },
  ];
}

/** One Markdown report, read as the dashboard its frontmatter, prose and block fences describe. */
export function parseReportFile(file: string, text: string, path?: string): SpecFile<"dashboard"> {
  const base = path ?? file.slice(file.lastIndexOf("/") + 1);
  const name = base.slice(0, -REPORT_EXTENSION.length);
  const { document, diagnostics, breaks } = readReport(file, text);
  const result: SpecFile<"dashboard"> = {
    kind: "dashboard",
    name,
    file,
    document,
    diagnostics,
    report: { breaks },
  };
  if (!DASHBOARD_PATH_PATTERN.test(name)) {
    diagnostics.push({
      code: "HM1004",
      severity: "error",
      message: `invalid report file name "${base}"`,
      file,
      help: name.includes("/")
        ? "report and folder names are lowercase letters, digits, _ and -, such as finance/2026-10.md"
        : "report names are lowercase letters, digits, _ and -, such as 2026-10.md",
      docs: docsCommand("HM1004"),
    });
  }
  diagnostics.push(...reservedPage(name, file));
  if (diagnostics.some((d) => d.severity === "error")) return result;
  const parsed = reportSchema.safeParse(document.value);
  if (!parsed.success) {
    diagnostics.push(...issuesToDiagnostics(parsed.error.issues, { root: reportSchema, document }));
    return result;
  }
  const { pdf, ...spec } = parsed.data;
  result.spec = spec;
  if (pdf !== undefined) result.report = { breaks, pdf };
  return result;
}

/** The columns of a database source, as Hatchmark reads them. */
export interface DatabaseSchema {
  columns: { name: string; type: string }[];
  /** Exact decimal columns (NUMERIC, DECIMAL) the database driver delivers as DOUBLE (HM4080). */
  decimals: string[];
  /**
   * "database" when read from the database itself, "cached" from a local copy younger than the
   * source's max_age, "copy" from the newest local copy when the credentials are not set.
   */
  origin: "database" | "cached" | "copy";
  /** For "cached" and "copy": when the copy was fetched, ISO 8601 UTC. */
  stored_at?: string;
}

/** A failure the host reports for a database source: its diagnostic code, message and help. */
export interface DatabaseProblem {
  code: string;
  message: string;
  help?: string;
}

/**
 * How the engine reads a project. The core never touches a file system itself, so it runs
 * unchanged in Node, a browser or a worker; the CLI passes a Node implementation (src/node/host.ts).
 * Every path is project-relative with forward slashes.
 */
export interface ProjectHost {
  /** Shown in messages, such as the project's absolute directory. */
  readonly label: string;
  /** The file's text, or undefined when it does not exist or cannot be read. */
  readText(file: string): Promise<string | undefined>;
  /** Names of the files (not directories) directly inside a directory; empty when it is missing. */
  listFiles(dir: string): Promise<string[]>;
  /**
   * Optional: names of the directories directly inside a directory, links excluded; empty when it
   * is missing. Dashboards and reports in these folders are read too. Hosts without it read only
   * the files directly inside the dashboards and reports directories.
   */
  listDirs?(dir: string): Promise<string[]>;
  /**
   * Optional: the name of every entry in a directory of the project, links included, spelled as the
   * directory stores it. Hosts without it fall back to listFiles.
   */
  listNames?(dir: string): Promise<string[]>;
  /** Whether the path is an existing file. */
  isFile(file: string): Promise<boolean>;
  /**
   * Optional: whether the path exists and, after resolving every link in it, leads outside the
   * project's own resolved directory. False when the path is missing or cannot be resolved, such as
   * a link loop. Hosts without links leave it out.
   */
  leavesProject?(file: string): Promise<boolean>;
  /**
   * Optional: whether the path exists but is not a regular file, such as a folder or a pipe, found
   * without opening it. Hosts without such entries leave it out.
   */
  notRegularFile?(file: string): Promise<boolean>;
  /**
   * Up to the first bytes of a file decoded as UTF-8, and whether that is the whole file; undefined
   * when it cannot be read.
   */
  readHead(file: string, bytes: number): Promise<{ text: string; complete: boolean } | undefined>;
  /**
   * Optional: the column names of a Parquet or JSON source, as the host's query engine reads the
   * file; undefined when it cannot tell. Hosts without a query engine leave it out, and those
   * sources keep unknown columns.
   */
  columns?(file: string, source: FileSource): Promise<string[] | undefined>;
  /**
   * Optional: the column names and types of a source as the host's query engine reads it, with the
   * source's reader options; undefined when it cannot tell. Read only for sources whose columns an
   * in_table or not_in_table filter compares, that have a column a block groups by, or that a
   * dashboard with a by or split block reads (unless LoadOptions.axisSchemas is false).
   */
  columnTypes?(
    file: string,
    source: FileSource,
  ): Promise<{ name: string; type: string }[] | undefined>;
  /**
   * Optional: the distinct non-null values of a column of a file source, as text; undefined when it
   * cannot tell or the column has too many. Read only for the region column of a map block.
   */
  regionValues?(file: string, source: FileSource, column: string): Promise<string[] | undefined>;
  /**
   * Optional: the columns of a database source, without reading its rows. Rejects with a
   * DatabaseProblem when the database cannot be read. Hosts without database access leave it out,
   * and those sources keep unknown columns.
   */
  database?(name: string, source: DatabaseSource): Promise<DatabaseSchema>;
  /** Optional: whether an environment variable is set and not empty. */
  variableSet?(name: string): boolean;
  /**
   * Optional: up to the first bytes of a regular file inside the project, as bytes and decoded as
   * UTF-8, and whether that is the whole file; undefined when the path, after resolving links,
   * leaves the project or is not a regular file. Brand assets such as brand.logo and the favicons
   * are read only through it, so hosts without it show no logo and no favicon.
   */
  readAsset?(
    file: string,
    bytes: number,
  ): Promise<{ text: string; bytes: Uint8Array; complete: boolean } | undefined>;
}

const FILTER_VALUE_KEYS = new Set(["value", "values", "from", "to"]);

function commentedValues(document: SpecDocument): Diagnostic[] {
  const found: Diagnostic[] = [];
  const text = document.text;
  const check = (node: SpecNode, flow = false): void => {
    if (node.kind === "array") {
      for (const item of node.items) check(item, flow || node.flow);
      return;
    }
    const plain =
      (node.kind === "string" && node.style === "plain") ||
      node.kind === "number" ||
      node.kind === "boolean";
    if (!plain) return;
    const comment = /^[ \t]+#/.exec(text.slice(node.end));
    if (comment === null) return;
    const lineEnd = text.slice(node.end).search(/\r\n|\r|\n|$/);
    const line = text.slice(node.start, node.end + lineEnd);
    const written = (flow ? line.replace(/[\s,\]}]+$/, "") : line).trimEnd();
    found.push({
      code: "HM1008",
      severity: "warning",
      message: `this value is read as ${JSON.stringify(node.value)}: the text after # is a comment`,
      file: document.file,
      ...document.location(node.start, node.end + lineEnd),
      help: `quote it if the # is part of the value: ${JSON.stringify(written)}`,
      docs: docsCommand("HM1008"),
    });
  };
  const walk = (node: SpecNode | undefined): void => {
    if (node === undefined) return;
    if (node.kind === "array") for (const item of node.items) walk(item);
    if (node.kind !== "object") return;
    const flow = node.flow;
    const keys = new Set(node.members.map((m) => m.key));
    const select = node.members.some(
      (m) => m.key === "type" && m.value.kind === "string" && m.value.value === "select",
    );
    for (const member of node.members) {
      if (
        (keys.has("op") && FILTER_VALUE_KEYS.has(member.key)) ||
        (select && member.key === "default") ||
        member.key === "sql"
      )
        check(member.value, flow);
      else walk(member.value);
    }
  };
  walk(document.root);
  return found;
}

function dirSetting(
  config: SpecFile<"project">,
  key: "metricsDir" | "dashboardsDir" | "segmentsDir",
): string {
  const fallback = key === "segmentsDir" ? "segments" : PROJECT_DEFAULTS[key];
  if (config.spec) return config.spec[key] ?? fallback;
  const raw = (config.document.value as Record<string, unknown> | undefined)?.[key];
  return typeof raw === "string" ? raw : fallback;
}

async function listTree(host: ProjectHost, dir: string): Promise<string[]> {
  const folders = (await host.listDirs?.(dir)) ?? [];
  const nested = await Promise.all(
    folders
      .filter((name) => !name.startsWith("."))
      .map(async (folder) =>
        (await listTree(host, `${dir}/${folder}`)).map((name) => `${folder}/${name}`),
      ),
  );
  return [...(await host.listFiles(dir)), ...nested.flat()];
}

export interface LoadOptions {
  /**
   * Whether to read the reader's schema of every source a dashboard with a by or split block reads,
   * which check and build compare those columns with (HM2018). Defaults to true; a caller that
   * reloads the project per request and never reports HM2018 sets it to false.
   */
  axisSchemas?: boolean;
  /**
   * The database sources whose columns to read through ProjectHost.database, by name. Defaults to
   * every database source; the others keep unknown columns, as with a host without database access.
   */
  databases?: ReadonlySet<string>;
}

const DATABASE_READS = 8;

type DatabaseRead = { schema: DatabaseSchema } | { error: unknown };

function readDatabases(
  host: ProjectHost,
  sources: Record<string, Source>,
  wanted: ReadonlySet<string> | undefined,
): Map<string, Promise<DatabaseRead>> {
  const reads = new Map<string, Promise<DatabaseRead>>();
  const read = host.database?.bind(host);
  if (read === undefined) return reads;
  let free = DATABASE_READS;
  const waiting: (() => void)[] = [];
  const take = (): Promise<void> => {
    if (free > 0) {
      free--;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiting.push(resolve));
  };
  const give = (): void => {
    const next = waiting.shift();
    if (next === undefined) free++;
    else next();
  };
  for (const [name, source] of Object.entries(sources)) {
    if (!isDatabaseSource(source) || (wanted !== undefined && !wanted.has(name))) continue;
    reads.set(
      name,
      take()
        .then(() => read(name, source))
        .then(
          (schema): DatabaseRead => ({ schema }),
          (error: unknown): DatabaseRead => ({ error }),
        )
        .finally(give),
    );
  }
  return reads;
}

/**
 * Reads hatchmark.yaml, every metric and dashboard file (dashboards and reports in folders too), and checks that each source's data file
 * exists. Returns undefined for the project when there is no config file. A spec file with another
 * extension (a .json or .yml file) is not read; each one gets HM1007 naming the .yaml file expected.
 */
export async function loadProject(
  host: ProjectHost,
  options: LoadOptions = {},
): Promise<{ project?: Project; diagnostics: Diagnostic[] }> {
  const unread: Diagnostic[] = [];
  const flagUnread = (file: string): void => {
    const ext = UNREAD_EXTENSIONS.find((e) => file.endsWith(e)) ?? "";
    const expected = `${file.slice(0, -ext.length)}${SPEC_EXTENSION}`;
    unread.push({
      code: "HM1007",
      severity: "error",
      message: `${file} is not read: spec files are YAML, in ${expected}`,
      file,
      help: `write it as YAML in ${expected} and delete ${file}`,
      docs: docsCommand("HM1007"),
    });
  };
  for (const file of UNREAD_CONFIG_FILES) if (await host.isFile(file)) flagUnread(file);
  const configText = await host.readText(CONFIG_FILE);
  if (configText === undefined) {
    if (unread.length > 0) return { diagnostics: unread };
    return {
      diagnostics: [
        {
          code: "HM1005",
          severity: "error",
          message: `no ${CONFIG_FILE} in ${host.label}`,
          help: "run from the project root, pass --cwd <dir>, or create a project with hatchmark init",
          docs: docsCommand("HM1005"),
        },
      ],
    };
  }
  const config = parseSpecFile("project", CONFIG_FILE, configText);
  const project: Project = {
    config,
    metrics: new Map(),
    dashboards: new Map(),
    segments: new Map(),
    missingData: new Set(),
    columns: new Map(),
    columnTypes: new Map(),
    databases: new Map(),
  };

  for (const [kind, key, target] of [
    ["metric", "metricsDir", project.metrics],
    ["dashboard", "dashboardsDir", project.dashboards],
    ["segment", "segmentsDir", project.segments],
  ] as const) {
    const dir = normalizePath(dirSetting(config, key));
    const root = dir === "" || dir === ".";
    const listed =
      kind === "dashboard" && !root ? await listTree(host, dir) : await host.listFiles(dir);
    listed.sort();
    const inDir = (name: string): string => (root ? name : `${dir}/${name}`);
    if (!root)
      for (const name of listed)
        if (UNREAD_EXTENSIONS.some((e) => name.endsWith(e))) flagUnread(inDir(name));
    for (const name of listed.filter((n) => n.endsWith(SPEC_EXTENSION))) {
      const file = inDir(name);
      const text = await host.readText(file);
      if (text === undefined) continue;
      const spec = parseSpecFile(kind, file, text, name);
      (target as Map<string, SpecFile>).set(spec.name, spec);
    }
  }

  const reported: Diagnostic[] = [];
  for (const name of (await listTree(host, REPORTS_DIR)).sort()) {
    if (!name.endsWith(REPORT_EXTENSION)) continue;
    const file = `${REPORTS_DIR}/${name}`;
    const text = await host.readText(file);
    if (text === undefined) continue;
    const report = parseReportFile(file, text, name);
    const taken = project.dashboards.get(report.name);
    if (taken !== undefined) {
      reported.push({
        code: "HM1004",
        severity: "error",
        message: `report "${report.name}" has the name of the dashboard in ${taken.file}`,
        file,
        help: "rename the report or the dashboard: both are pages at /<name>/ and render takes either name",
        docs: docsCommand("HM1004"),
      });
      continue;
    }
    project.dashboards.set(report.name, report);
  }

  const diagnostics: Diagnostic[] = [...unread, ...reported];
  const databaseReads = readDatabases(host, config.spec?.sources ?? {}, options.databases);
  for (const [name, source] of Object.entries(config.spec?.sources ?? {})) {
    if (source.type === "lookup") continue;
    if (isDatabaseSource(source)) {
      const read = databaseReads.get(name);
      if (read !== undefined) {
        diagnostics.push(...readDatabase(project, config.document, name, source, await read));
      }
      continue;
    }
    if (isRemoteSource(source)) {
      diagnostics.push(...remoteVariables(host, config.document, name, source));
      continue;
    }
    if (GLOB_CHARACTERS.test(source.path)) continue;
    const file = normalizePath(source.path);
    if (await host.leavesProject?.(file)) {
      project.outsideData ??= new Set();
      project.outsideData.add(name);
      continue;
    }
    if (await host.isFile(file)) {
      let blocked: { code: "HM2010" | "HM2074"; message: string; help: string } | undefined;
      for (const suffix of sourceCompanions(source)) {
        if (blocked !== undefined) break;
        const companion = `${file}${suffix}`;
        if (await host.leavesProject?.(companion)) {
          blocked = {
            code: "HM2074",
            message: `"${companion}" leads outside the project through a link`,
            help: "copy the data file into the project, or point the source at a file inside it",
          };
        } else if (await host.notRegularFile?.(companion)) {
          blocked = {
            code: "HM2010",
            message: `"${companion}" is not a regular file`,
            help: "point the source at a data file; a folder, pipe or device is not read",
          };
        }
      }
      if (blocked !== undefined) {
        project.missingData.add(name);
        const pointer = `/sources/${name}/path`;
        diagnostics.push({
          ...blocked,
          severity: "error",
          file: CONFIG_FILE,
          pointer,
          ...config.document.locationOf(pointer),
          docs: docsCommand(blocked.code),
        });
        continue;
      }
      if (source.type === "csv" && source.header !== false) {
        const header = await readCsvHeader(host, file, source.delimiter ?? ",");
        if (header === "too-long") {
          const pointer = `/sources/${name}/path`;
          diagnostics.push({
            code: "HM2014",
            severity: "error",
            message: `the first record of "${source.path}" is longer than ${CSV_HEADER_LIMIT / 1024 / 1024} MiB`,
            file: CONFIG_FILE,
            pointer,
            ...config.document.locationOf(pointer),
            help: "check the delimiter and quoting, or set header: false",
            docs: docsCommand("HM2014"),
          });
        } else if (header !== undefined) {
          project.columns.set(name, header);
        }
      } else if (source.type !== "csv" && host.columns) {
        let missing:
          | { code: "HM2042" | "HM2015" | "HM2043"; message?: string; help?: string }
          | undefined;
        const columns = await host.columns(file, source).catch((error: unknown) => {
          const { code, message, help } = error as Partial<DatabaseProblem>;
          if (code === "HM2042" || code === "HM2015" || code === "HM2043") {
            missing = {
              code,
              ...(message !== undefined ? { message } : {}),
              ...(help !== undefined ? { help } : {}),
            };
          }
          return undefined;
        });
        if (columns !== undefined) project.columns.set(name, columns);
        if (missing !== undefined) {
          project.missingData.add(name);
          const pointer = `/sources/${name}/table`;
          diagnostics.push({
            code: missing.code,
            severity: "error",
            message: missing.message ?? `table of source "${name}" not found`,
            file: CONFIG_FILE,
            pointer,
            ...config.document.locationOf(pointer),
            ...(missing.help !== undefined ? { help: missing.help } : {}),
            docs: docsCommand(missing.code),
          });
          continue;
        }
      }
      if (
        host.columnTypes &&
        (typedSources(project, options.axisSchemas !== false).has(name) ||
          source.type === "sqlite" ||
          source.type === "duckdb")
      ) {
        const types = await host.columnTypes(file, source).catch(() => undefined);
        if (types !== undefined) project.columnTypes.set(name, types);
      }
      for (const column of host.regionValues ? regionColumns(project) : []) {
        if (hasColumn(project.columns.get(name), column) === false) continue;
        const values = await host.regionValues?.(file, source, column).catch(() => undefined);
        if (values === undefined) continue;
        project.regionValues ??= new Map();
        const own = project.regionValues.get(name) ?? new Map<string, string[]>();
        own.set(column.toLowerCase(), values);
        project.regionValues.set(name, own);
      }
      continue;
    }
    project.missingData.add(name);
    const pointer = `/sources/${name}/path`;
    diagnostics.push({
      code: "HM2010",
      severity: "error",
      message: `data file "${source.path}" for source "${name}" not found`,
      file: CONFIG_FILE,
      pointer,
      ...config.document.locationOf(pointer),
      docs: docsCommand("HM2010"),
    });
  }
  diagnostics.push(...(await readLogo(host, project)));
  diagnostics.push(...(await readFavicons(host, project)));
  return { project, diagnostics };
}

const DATABASE_POINTERS: Record<string, string> = {
  HM2040: "env",
  HM2041: "env",
  HM2042: "table",
  HM2045: "timezone",
};

function readDatabase(
  project: Project,
  document: SpecDocument,
  name: string,
  source: DatabaseSource,
  read: DatabaseRead,
): Diagnostic[] {
  if ("schema" in read) {
    const { schema } = read;
    project.databases.set(name, schema);
    project.columns.set(
      name,
      schema.columns.map((c) => c.name),
    );
    project.columnTypes.set(name, schema.columns);
    if (schema.origin !== "copy") return [];
    const pointer = `/sources/${name}/env`;
    return [
      {
        code: "HM2040",
        severity: "note",
        message: `${source.env} is not set; the columns of "${name}" are checked against the local copy fetched ${schema.stored_at ?? "earlier"}`,
        file: CONFIG_FILE,
        pointer,
        ...document.locationOf(pointer),
        help: `set ${source.env} to check against the database itself`,
        docs: docsCommand("HM2040"),
      },
    ];
  }
  const problem = read.error as Partial<DatabaseProblem>;
  const code =
    typeof problem.code === "string" && isDiagnosticCode(problem.code) ? problem.code : "HM2015";
  const key = DATABASE_POINTERS[code] ?? "";
  const pointer = `/sources/${name}${key !== "" && (key !== "table" || ("table" in source && source.table !== undefined)) ? `/${key}` : ""}`;
  project.missingData.add(name);
  return [
    {
      code,
      severity: code === "HM2040" ? "warning" : "error",
      message:
        code === "HM2040"
          ? `${problem.message ?? "credentials not set"}; the columns of "${name}" are not checked`
          : (problem.message ?? String(read.error)),
      file: CONFIG_FILE,
      pointer,
      ...document.locationOf(pointer),
      ...(problem.help !== undefined ? { help: problem.help } : {}),
      docs: docsCommand(code),
    },
  ];
}

function regionColumns(project: Project): string[] {
  const columns = [...project.dashboards.values()].flatMap((d) =>
    leafBlocks(d.spec?.blocks ?? []).flatMap(({ block }) =>
      block.type === "map" ? [block.region.toLowerCase()] : [],
    ),
  );
  return [...new Set(columns)].sort();
}

function typedSources(project: Project, axisSchemas: boolean): Set<string> {
  const out = new Set<string>();
  const filters = [
    ...[...project.metrics.values()].flatMap((m) => {
      const spec = m.spec;
      return spec && (spec.type === "aggregate" || spec.type === "sql")
        ? (spec.filters ?? []).map((f) => ({ f, table: spec.table }))
        : [];
    }),
    ...[...project.metrics.values()].flatMap((m) => {
      const spec = m.spec;
      if (!spec || (spec.type !== "aggregate" && spec.type !== "sql")) return [];
      return (spec.segments ?? []).flatMap((s) =>
        (project.segments.get(s)?.spec?.filters ?? []).map((f) => ({ f, table: spec.table })),
      );
    }),
  ];
  for (const { f, table } of filters) {
    if (f.op !== "in_table" && f.op !== "not_in_table") continue;
    out.add(table);
    out.add(f.table);
  }
  for (const { spec } of project.metrics.values()) {
    if (spec?.type === "sql" && spec.additive && plainAggregate(spec.sql)?.fn === "sum") {
      out.add(spec.table);
    }
  }
  const toggled = [...project.dashboards.values()].flatMap((d) =>
    (d.spec?.filters ?? []).flatMap((filter) =>
      filter.type === "segment"
        ? filter.segments.flatMap((s) => project.segments.get(s)?.spec?.filters ?? [])
        : [],
    ),
  );
  const sources = Object.keys(project.config.spec?.sources ?? {});
  const having = (column: string) =>
    sources.filter((source) => {
      const columns = project.columns.get(source);
      return columns === undefined || hasColumn(columns, column) === true;
    });
  for (const f of toggled) {
    if (f.op !== "in_table" && f.op !== "not_in_table") continue;
    out.add(f.table);
    for (const source of having(f.column)) out.add(source);
  }
  const categories = [...project.dashboards.values()].flatMap((d) =>
    leafBlocks(d.spec?.blocks ?? []).flatMap(({ block }) =>
      block.type === "bar" ||
      block.type === "pie" ||
      block.type === "donut" ||
      block.type === "bar_list"
        ? (block.by ?? [])
        : block.type === "table" && block.by.length === 1
          ? block.by
          : block.type === "map"
            ? [block.region]
            : block.type === "heatmap"
              ? [block.y]
              : [],
    ),
  );
  for (const column of categories) for (const source of having(column)) out.add(source);
  for (const d of axisSchemas ? project.dashboards.values() : []) {
    const grouped = leafBlocks(d.spec?.blocks ?? []).some(
      ({ block }) =>
        ("by" in block && block.by !== undefined) ||
        ("split" in block && block.split !== undefined),
    );
    if (grouped)
      for (const source of dashboardDependencies(project, d.name).sources) out.add(source);
  }
  for (const d of project.dashboards.values()) {
    for (const filter of d.spec?.filters ?? []) {
      if (filter.type !== "select") continue;
      const written = [
        ...(filter.default === undefined ? [] : [filter.default].flat()),
        ...(filter.options ?? []),
      ];
      if (!written.some((value) => typeof value === "number")) continue;
      for (const source of having(filter.column)) out.add(source);
    }
  }
  return out;
}

function remoteVariables(
  host: ProjectHost,
  document: SpecDocument,
  name: string,
  source: RemoteSource,
): Diagnostic[] {
  if (source.storage.credentials === "ambient") {
    if (host.variableSet?.("HATCHMARK_NO_AMBIENT_CREDENTIALS") !== true) return [];
    const pointer = `/sources/${name}/storage/credentials`;
    return [
      {
        code: "HM2054",
        severity: "warning",
        message: `source "${name}" asks for ambient credentials, and HATCHMARK_NO_AMBIENT_CREDENTIALS forbids them on this machine; build cannot read it`,
        file: CONFIG_FILE,
        pointer,
        ...document.locationOf(pointer),
        help: "name the credential variables in storage instead, or unset HATCHMARK_NO_AMBIENT_CREDENTIALS where the project is trusted",
        docs: docsCommand("HM2054"),
      },
    ];
  }
  const fields: ("key_id_env" | "secret_env" | "connection_string_env")[] = /^(azure|az):/.test(
    source.path,
  )
    ? ["connection_string_env"]
    : ["key_id_env", "secret_env"];
  return fields.flatMap((field) => {
    const variable = source.storage[field];
    if (variable === undefined || host.variableSet === undefined || host.variableSet(variable)) {
      return [];
    }
    const pointer = `/sources/${name}/storage/${field}`;
    return [
      {
        code: "HM2047",
        severity: "warning",
        message: `${variable} is not set or empty; source "${name}" cannot be read from cloud storage and its columns are not checked`,
        file: CONFIG_FILE,
        pointer,
        ...document.locationOf(pointer),
        help: `set ${variable} to the credential, for example in .env`,
        docs: docsCommand("HM2047"),
      },
    ];
  });
}

/** The longest CSV header Hatchmark reads; a longer first record is an error, never a partial list. */
export const CSV_HEADER_LIMIT = 16 * 1024 * 1024;

/** The column names of a file source's file, or undefined when they cannot be read. */
export async function fileColumns(
  host: ProjectHost,
  source: FileSource,
): Promise<string[] | undefined> {
  if (isRemotePath(source.path)) return undefined;
  const file = normalizePath(source.path);
  if (source.type === "csv") {
    if (source.header === false) return undefined;
    const header = await readCsvHeader(host, file, source.delimiter ?? ",");
    return header === "too-long" ? undefined : header;
  }
  return host.columns ? await host.columns(file, source).catch(() => undefined) : undefined;
}

async function readCsvHeader(
  host: ProjectHost,
  file: string,
  delimiter: string,
): Promise<string[] | "too-long" | undefined> {
  for (let bytes = 64 * 1024; ; bytes *= 4) {
    const head = await host.readHead(file, Math.min(bytes, CSV_HEADER_LIMIT));
    if (head === undefined) return undefined;
    const record = parseCsvRecord(head.text.replace(/^\ufeff/, ""), delimiter, head.complete);
    if (record !== undefined || head.complete) return record;
    if (bytes >= CSV_HEADER_LIMIT) return "too-long";
  }
}

/**
 * Parses the first record of CSV text (RFC 4180 quoting). Returns undefined when the record does
 * not end inside the text, unless the text is the whole file (atEnd), or when a quote is left open.
 */
export function parseCsvRecord(
  text: string,
  delimiter: string,
  atEnd = false,
): string[] | undefined {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else {
        let end = text.indexOf('"', i);
        if (end === -1) end = text.length;
        field += text.slice(i, end);
        i = end - 1;
      }
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) {
      fields.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      fields.push(field);
      return fields;
    } else {
      let end = i + 1;
      while (end < text.length) {
        const next = text[end];
        if (next === delimiter || next === "\n" || next === "\r") break;
        end++;
      }
      field += text.slice(i, end);
      i = end - 1;
    }
  }
  if (quoted || !atEnd) return undefined;
  fields.push(field);
  return fields;
}

/** Every diagnostic produced while parsing the project's files. */
export function parseDiagnostics(project: Project): Diagnostic[] {
  return [
    ...project.config.diagnostics,
    ...[...project.metrics.values()].flatMap((m) => m.diagnostics),
    ...[...project.dashboards.values()].flatMap((d) => d.diagnostics),
    ...[...project.segments.values()].flatMap((s) => s.diagnostics),
  ];
}

/** Source text by file, for rendering diagnostics with their source lines. */
export function projectSources(project: Project): Map<string, string> {
  const sources = new Map<string, string>([[project.config.file, project.config.document.text]]);
  for (const spec of [
    ...project.metrics.values(),
    ...project.dashboards.values(),
    ...project.segments.values(),
  ]) {
    sources.set(spec.file, spec.document.text);
  }
  return sources;
}

/** Largest brand.logo accepted; the SVG is inlined into every page. */
export const LOGO_LIMIT = 64 * 1024;

async function readLogo(host: ProjectHost, project: Project): Promise<Diagnostic[]> {
  const logo = project.config.spec?.brand?.logo;
  if (logo === undefined) return [];
  const pointer = "/brand/logo";
  const at = {
    file: CONFIG_FILE,
    pointer,
    ...project.config.document.locationOf(pointer),
  };
  if (host.readAsset === undefined) return [];
  const read = await host.readAsset(normalizePath(logo), LOGO_LIMIT);
  if (read === undefined) {
    return [
      {
        code: "HM2060",
        severity: "error",
        message: `brand logo "${logo}" is not a file inside the project`,
        ...at,
        help: "check the path, which is relative to hatchmark.yaml and may not lead outside the project",
        docs: docsCommand("HM2060"),
      },
    ];
  }
  const problem = !read.complete
    ? `is larger than ${LOGO_LIMIT / 1024} KiB`
    : svgProblem(read.text);
  if (problem !== undefined) {
    return [
      {
        code: "HM2061",
        severity: "error",
        message: `brand logo "${logo}" ${problem}`,
        ...at,
        help: "export the logo as an optimised SVG, such as with SVGO",
        docs: docsCommand("HM2061"),
      },
    ];
  }
  project.logo = read.text;
  return [];
}

async function readFavicons(host: ProjectHost, project: Project): Promise<Diagnostic[]> {
  if (host.readAsset === undefined) return [];
  const diagnostics: Diagnostic[] = [];
  const favicons: { file: FaviconFile; bytes: Uint8Array }[] = [];
  const names = (host.listNames ? await host.listNames("") : await host.listFiles("")).sort();
  for (const file of FAVICON_FILES) {
    if (!names.includes(file)) continue;
    const read = await host.readAsset(file, FAVICON_LIMIT);
    const problem =
      read === undefined
        ? "is not a file inside the project"
        : !read.complete
          ? `is larger than ${FAVICON_LIMIT / 1024} KiB`
          : faviconProblem(file, read.bytes, read.text);
    if (read === undefined || problem !== undefined) {
      diagnostics.push({
        code: "HM2066",
        severity: "error",
        message: `favicon ${file} ${problem}`,
        file,
        help: "export the icon again from your design tool, or delete the file to build without it",
        docs: docsCommand("HM2066"),
      });
      continue;
    }
    favicons.push({ file, bytes: read.bytes });
  }
  for (const name of names) {
    if (!looksLikeFavicon(name) || (FAVICON_FILES as readonly string[]).includes(name)) continue;
    diagnostics.push({
      code: "HM2067",
      severity: "warning",
      message: `${name} is not used as a favicon`,
      file: name,
      help: `name it ${FAVICON_FILES.join(", ")}`,
      docs: docsCommand("HM2067"),
    });
  }
  if (favicons.length > 0) project.favicons = favicons;
  return diagnostics;
}
