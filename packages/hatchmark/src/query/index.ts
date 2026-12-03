import {
  type DashboardExecutor,
  planDashboard,
  readsNoData,
  runDashboard,
  unboundSelects,
} from "../compiler/index.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { SpecDocument } from "../diagnostics/yaml.js";
import type { Project } from "../spec/index.js";
import { issuesToDiagnostics } from "../spec/zod-diagnostics.js";
import { type QueryAnswer, toAnswer } from "./answer.js";
import { QUERY_DASHBOARD, QUERY_DASHBOARD_FILE, queryDashboard } from "./dashboard.js";
import { exposedColumns, isExposed } from "./exposure.js";
import { outboundDiagnostics } from "./outbound.js";
import { type MetricQuery, metricQuerySchema } from "./schema.js";

export * from "./answer.js";
export * from "./catalog.js";
export * from "./dashboard.js";
export * from "./exposure.js";
export * from "./outbound.js";
export * from "./schema.js";
export * from "./text.js";

const QUERY_INPUT = "query";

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
  if (parsed.success) {
    return { query: { ...parsed.data, metrics: parsed.data.metrics ?? [] }, diagnostics: [] };
  }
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
 * executor, assembly). Every diagnostic passes outboundDiagnostics.
 */
export async function answerQuery(
  project: Project,
  query: MetricQuery,
  executor: DashboardExecutor,
  now?: Date,
): Promise<{ answer?: QueryAnswer; diagnostics: Diagnostic[] }> {
  const { answer, diagnostics } = await answerUnfiltered(project, query, executor, now);
  return {
    ...(answer !== undefined ? { answer } : {}),
    diagnostics: outboundDiagnostics(diagnostics),
  };
}

/** Diagnostics of the query's own dashboard lose their file location: that file is only in memory. */
async function answerUnfiltered(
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
  const local = (list: Diagnostic[]) => {
    const shown = list.map((d) => {
      const at = d.file !== undefined && own.has(d.file) ? located(d) : d;
      return at.code === "HM2018" && at.expected !== undefined
        ? { ...at, expected: at.expected.filter(open) }
        : at;
    });
    const texts = shown.map((d) => JSON.stringify(d));
    return shown.filter((_, i) => texts.indexOf(texts[i] as string) === i);
  };
  const page =
    query.dashboard === undefined ? undefined : planDashboard(project, query.dashboard).plan;
  const geographies =
    page === undefined
      ? {}
      : Object.fromEntries(
          page.params.flatMap((p) =>
            p.kind === "select" && p.geos !== undefined ? [[p.id, p.geos] as const] : [],
          ),
        );
  const run = await runDashboard(
    built.project,
    QUERY_DASHBOARD,
    executor,
    now,
    built.bindings ?? {},
    page === undefined
      ? {}
      : {
          voting: page.horizons.filter((h) => h.votes),
          geographies,
          readsData: !readsNoData(page),
        },
  );
  const diagnostics = local(run.diagnostics);
  const plan = planDashboard(
    built.project,
    QUERY_DASHBOARD,
    page === undefined ? {} : { geographies },
  ).plan;
  if (run.data === undefined || plan === undefined) return { diagnostics };
  const { asOf } = run.data;
  const pageFile =
    query.dashboard === undefined ? undefined : project.dashboards.get(query.dashboard);
  const unbound =
    query.block === undefined || page === undefined || pageFile?.report !== undefined
      ? undefined
      : unboundSelects(pageFile?.spec?.filters, page);
  const blocks =
    unbound === undefined
      ? run.data.blocks
      : run.data.blocks.map((block) => {
          const planned = page?.blocks.find((b) => b.blockId === block.id);
          const unfiltered = planned === undefined || block.type === "text" ? [] : unbound(planned);
          return unfiltered.length > 0 ? { ...block, unfiltered } : block;
        });
  if (asOf === undefined) {
    return {
      diagnostics: [
        ...diagnostics,
        {
          code: "HM4032",
          severity: "error",
          message:
            query.block === undefined
              ? "the query reads no data, so it has no numbers to answer with"
              : `block "${query.block}" reads no data, so it has no numbers to answer with`,
          help: "ask about a metric, or about a block that shows one",
          docs: docsCommand("HM4032"),
        },
      ],
    };
  }
  return {
    answer: toAnswer(
      { ...query, metrics: built.metrics ?? query.metrics },
      built.shape,
      built.blocks,
      { ...run.data, blocks, asOf },
      plan,
      built.citable ? built.page : [],
      built.project,
      built.lowest,
      built.citable,
    ),
    diagnostics,
  };
}
