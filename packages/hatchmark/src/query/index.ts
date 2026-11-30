import { type DashboardExecutor, planDashboard, runDashboard } from "../compiler/index.js";
import type { Diagnostic } from "../diagnostics/index.js";
import { SpecDocument } from "../diagnostics/yaml.js";
import type { Project } from "../spec/index.js";
import { issuesToDiagnostics } from "../spec/zod-diagnostics.js";
import { type QueryAnswer, toAnswer } from "./answer.js";
import { QUERY_DASHBOARD, QUERY_DASHBOARD_FILE, queryDashboard } from "./dashboard.js";
import { exposedColumns, isExposed } from "./exposure.js";
import { type MetricQuery, metricQuerySchema } from "./schema.js";

export * from "./answer.js";
export * from "./catalog.js";
export * from "./dashboard.js";
export * from "./exposure.js";
export * from "./schema.js";
export * from "./text.js";

const QUERY_INPUT = "query";

const ENGINE_CODES = new Set([
  "HM2015",
  "HM2040",
  "HM2041",
  "HM2042",
  "HM2043",
  "HM2044",
  "HM2045",
  "HM2046",
  "HM2047",
  "HM2048",
  "HM2049",
  "HM2051",
]);

/**
 * A data read's failure without the database's or engine's own text, which can quote rows and
 * columns the project doesn't open to queries. hatchmark build and check report the full error.
 */
function scrubbed(d: Diagnostic): Diagnostic {
  if (!ENGINE_CODES.has(d.code)) return d;
  return {
    code: d.code,
    severity: d.severity,
    message:
      d.code === "HM2015"
        ? "the data for this question could not be read or computed"
        : "a source of this question could not be read",
    help: "run hatchmark build to see the full error",
    docs: d.docs,
  };
}

function located(d: Diagnostic): Diagnostic {
  const { file: _, range, frame, fix, ...rest } = d;
  return rest;
}

/** Validates a query given as plain data; diagnostics point into it with JSON Pointers. */
export function parseMetricQuery(input: unknown): {
  query?: MetricQuery;
  diagnostics: Diagnostic[];
} {
  const parsed = metricQuerySchema.safeParse(input);
  if (parsed.success) return { query: parsed.data, diagnostics: [] };
  const document = new SpecDocument(QUERY_INPUT, JSON.stringify(input ?? null));
  return {
    diagnostics: issuesToDiagnostics(parsed.error.issues, {
      root: metricQuerySchema,
      document,
    }).map(located),
  };
}

/**
 * Answers a query through the dashboard numbers path: the query becomes a one-block dashboard,
 * which runs exactly as build runs a dashboard (checks, plan, as-of from the source horizons,
 * executor, assembly). Diagnostics of the query's own dashboard lose their file location, since
 * that file exists only in memory.
 */
export async function answerQuery(
  project: Project,
  query: MetricQuery,
  executor: DashboardExecutor,
  now?: Date,
): Promise<{ answer?: QueryAnswer; diagnostics: Diagnostic[] }> {
  const built = queryDashboard(project, query);
  if (built.project === undefined) return { diagnostics: built.diagnostics };
  const own = new Set([QUERY_DASHBOARD_FILE, ...(built.segmentFile ? [built.segmentFile] : [])]);
  const exposed = exposedColumns(project);
  const open = (column: string) =>
    [...exposed.keys()].some((source) => isExposed(exposed, source, column));
  const local = (list: Diagnostic[]) =>
    list.map((d) => {
      const shown = scrubbed(d.file !== undefined && own.has(d.file) ? located(d) : d);
      return shown.code === "HM2018" && shown.expected !== undefined
        ? { ...shown, expected: shown.expected.filter(open) }
        : shown;
    });
  const page =
    query.dashboard === undefined ? undefined : planDashboard(project, query.dashboard).plan;
  const geographies =
    page === undefined
      ? {}
      : Object.fromEntries(
          page.params.flatMap((p) =>
            p.kind === "select" && p.geo !== undefined ? [[p.id, p.geo] as const] : [],
          ),
        );
  const run = await runDashboard(
    built.project,
    QUERY_DASHBOARD,
    executor,
    now,
    {},
    page === undefined ? {} : { voting: page.horizons.filter((h) => h.votes), geographies },
  );
  const diagnostics = local(run.diagnostics);
  const plan = planDashboard(
    built.project,
    QUERY_DASHBOARD,
    page === undefined ? {} : { geographies },
  ).plan;
  if (run.data === undefined || plan === undefined) return { diagnostics };
  return {
    answer: toAnswer(
      query,
      built.shape,
      built.blocks,
      run.data,
      plan,
      built.citable ? built.page : [],
      built.project,
      built.lowest,
    ),
    diagnostics,
  };
}
