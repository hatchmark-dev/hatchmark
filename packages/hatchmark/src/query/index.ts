import {
  type DashboardData,
  type DashboardExecutor,
  planDashboard,
  type QueryPlan,
  readsNoData,
  runDashboard,
  unboundSelects,
} from "../compiler/index.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { SpecDocument } from "../diagnostics/yaml.js";
import type { GeographyId, Project } from "../spec/index.js";
import { issuesToDiagnostics } from "../spec/zod-diagnostics.js";
import { type QueryAnswer, toAnswer } from "./answer.js";
import {
  QUERY_DASHBOARD,
  QUERY_DASHBOARD_FILE,
  type QueryDashboard,
  queryDashboard,
} from "./dashboard.js";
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

/** A fixed as_of dates the answer even when no metric reads data, such as a formula of numbers. */
function datedByQuery(query: MetricQuery): boolean {
  return (
    query.as_of !== undefined &&
    query.as_of !== "latest_data" &&
    query.as_of !== "latest_common_data"
  );
}

/** Diagnostics of the query's own dashboard lose their file location: that file is only in memory. */
async function answerUnfiltered(
  project: Project,
  query: MetricQuery,
  executor: DashboardExecutor,
  now?: Date,
): Promise<{ answer?: QueryAnswer; diagnostics: Diagnostic[] }> {
  const asked = askedDashboard(project, query);
  if ("diagnostics" in asked) return { diagnostics: asked.diagnostics };
  const { built, page, geographies } = asked;
  const run = await runDashboard(
    built.project,
    QUERY_DASHBOARD,
    executor,
    now,
    built.bindings ?? {},
    page === undefined
      ? { readsData: datedByQuery(query) }
      : {
          voting: page.horizons.filter((h) => h.votes),
          geographies,
          readsData: !readsNoData(page) || datedByQuery(query),
        },
  );
  return answerFrom(project, query, asked, run.data, asked.local(run.diagnostics));
}

/**
 * Answers a block question from the data a built page shows in the state the question names
 * (its range, filters and segments), instead of running the block's queries: the same plan,
 * assembly checks and formatting as answerQuery, with that state's numbers.
 */
export function answerFromPage(
  project: Project,
  query: MetricQuery,
  shown: DashboardData & { asOf?: string },
): { answer?: QueryAnswer; diagnostics: Diagnostic[] } {
  const asked = askedDashboard(project, query);
  if ("diagnostics" in asked) return { diagnostics: outboundDiagnostics(asked.diagnostics) };
  const block = shown.blocks.find((b) => b.id === query.block);
  if (query.block === undefined || block === undefined) {
    return {
      diagnostics: [
        {
          code: "HM0002",
          severity: "error",
          message: `the page shows no block "${query.block ?? ""}" to answer from`,
          docs: docsCommand("HM0002"),
        },
      ],
    };
  }
  const { answer, diagnostics } = answerFrom(
    project,
    query,
    asked,
    { ...shown, blocks: [block] },
    [],
  );
  return {
    ...(answer !== undefined ? { answer } : {}),
    diagnostics: outboundDiagnostics(diagnostics),
  };
}

interface AskedDashboard {
  built: QueryDashboard & { project: Project };
  page: QueryPlan | undefined;
  geographies: Readonly<Record<string, readonly GeographyId[]>>;
  local(list: Diagnostic[]): Diagnostic[];
}

function askedDashboard(
  project: Project,
  query: MetricQuery,
): AskedDashboard | { diagnostics: Diagnostic[] } {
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
  return { built: { ...built, project: built.project }, page, geographies, local };
}

function answerFrom(
  project: Project,
  query: MetricQuery,
  { built, page, geographies }: AskedDashboard,
  data: (DashboardData & { asOf?: string }) | undefined,
  diagnostics: Diagnostic[],
): { answer?: QueryAnswer; diagnostics: Diagnostic[] } {
  const plan = planDashboard(
    built.project,
    QUERY_DASHBOARD,
    page === undefined ? {} : { geographies },
  ).plan;
  if (data === undefined || plan === undefined) return { diagnostics };
  const { asOf } = data;
  const pageFile =
    query.dashboard === undefined ? undefined : project.dashboards.get(query.dashboard);
  const unbound =
    query.block === undefined || page === undefined || pageFile?.report !== undefined
      ? undefined
      : unboundSelects(pageFile?.spec?.filters, page);
  const blocks =
    unbound === undefined
      ? data.blocks
      : data.blocks.map((block) => {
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
      { ...data, blocks, asOf },
      plan,
      built.citable ? built.page : [],
      built.project,
      built.lowest,
      built.citable,
    ),
    diagnostics,
  };
}
