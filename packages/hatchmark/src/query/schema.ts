import { z } from "zod";
import {
  columnName,
  comparison,
  customIssue,
  DASHBOARD_PATH_PATTERN,
  grainSchema,
  identifier,
  rangeSchema,
} from "../spec/common.js";
import { filterSchema } from "../spec/metric.js";

export const QUERY_MAX_METRICS = 6;
export const QUERY_MAX_BY = 2;
export const QUERY_MAX_SEGMENTS = 3;
export const QUERY_DEFAULT_LIMIT = 50;
export const QUERY_MAX_LIMIT = 500;

const sortSchema = z.strictObject({
  by: z.string().min(1).meta({ description: "A metric name or a column in by." }),
  order: z.enum(["asc", "desc"]),
});

/**
 * One question about metrics: their values over a range, as a time series with grain, or by up to
 * two columns. It is answered through the same plan, executor and formatting as a dashboard block.
 */
export const metricQuerySchema = z
  .strictObject({
    metrics: z.array(identifier).min(1).max(QUERY_MAX_METRICS).optional().meta({
      description: "Metric names, the file names under metrics/. Required unless block is set.",
    }),
    range: rangeSchema.optional().meta({
      description:
        'The window, as a dashboard period range. Defaults to the dashboard\'s period when "dashboard" is set, else last_12_months.',
    }),
    as_of: z
      .union([z.literal("latest_data"), z.literal("latest_common_data"), z.iso.date()])
      .optional()
      .meta({ description: "The date windows end on. Defaults like range." }),
    compare: comparison.optional().meta({
      description:
        "A comparison window for single values. Defaults to the dashboard's compare, else previous_period.",
    }),
    grain: grainSchema
      .optional()
      .meta({ description: "Time buckets: answers with a series instead of a single value." }),
    by: z
      .array(columnName)
      .min(1)
      .max(QUERY_MAX_BY)
      .optional()
      .meta({ description: "Columns to group by: one value per group, with a total row." }),
    filters: z.array(filterSchema).min(1).optional().meta({
      description: "Row filters, all of which must hold, in the metric filter grammar.",
    }),
    segments: z.array(identifier).max(QUERY_MAX_SEGMENTS).optional().meta({
      description:
        "Segment names, combined with AND as on a dashboard. With dashboard, names the page's segment control offers replace its selection, as a reader's pick does; [] clears it.",
    }),
    sort: sortSchema.optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(QUERY_MAX_LIMIT)
      .optional()
      .meta({
        description: `Groups returned with by; the rest fold into one Other row. Default ${QUERY_DEFAULT_LIMIT}.`,
      }),
    dashboard: z
      .string()
      .regex(DASHBOARD_PATH_PATTERN, {
        error:
          "dashboard names are lowercase letters, digits, _ and -, such as sales-overview, with any folders before them, such as finance/close",
      })
      .optional()
      .meta({
        description:
          "A dashboard name: read with its period and filter defaults, as that page shows its numbers.",
      }),
    block: z.string().min(1).optional().meta({
      description:
        "A block id of the dashboard, as list_dashboards gives it: answers with exactly the numbers that block shows, for any block type. The block brings its own metrics, grain and groups.",
    }),
    project: z.string().min(1).optional(),
  })
  .superRefine((q, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue(customIssue("HM3007", path, message));
    const repeated = (list: readonly string[] | undefined) =>
      (list ?? []).findIndex((item, i) => list?.indexOf(item) !== i);
    for (const key of ["metrics", "by", "segments"] as const) {
      const at = repeated(q[key]);
      if (at >= 0) issue([key, at], `"${q[key]?.[at]}" is listed twice`);
    }
    (q.filters ?? []).forEach((f, i) => {
      if (f.op === "in_table" || f.op === "not_in_table") {
        issue(
          ["filters", i, "op"],
          `${f.op} reads another source; put it in a segment and name the segment in segments`,
        );
      }
    });
    if (q.block !== undefined) {
      if (q.dashboard === undefined) {
        issue(["block"], "a block belongs to a dashboard; add dashboard");
      }
      for (const key of ["metrics", "grain", "by", "sort", "limit"] as const) {
        if (q[key] !== undefined) {
          issue([key], `the block shows its own ${key}; remove "${key}", or remove block`);
        }
      }
      return;
    }
    if (q.metrics === undefined) {
      issue(["metrics"], "name the metrics to read, or a dashboard and one of its blocks");
    }
    const grouped = q.grain !== undefined || q.by !== undefined;
    if (grouped && q.compare !== undefined && q.compare !== "none") {
      issue(
        ["compare"],
        "compare works on single values; remove grain and by, or ask for each window separately",
      );
    }
    if (q.grain !== undefined) {
      if ((q.by?.length ?? 0) > 1) {
        issue(["by"], "a series splits by one column; remove a column from by, or remove grain");
      } else if (q.by !== undefined && (q.metrics?.length ?? 0) > 1) {
        issue(["by"], "a series split by a column shows one metric; keep one metric, or remove by");
      }
      for (const key of ["sort", "limit"] as const) {
        if (q[key] !== undefined) {
          issue(
            [key],
            `a series lists every bucket in order; remove "${key}", or use by without grain`,
          );
        }
      }
    } else if (q.by === undefined) {
      for (const key of ["sort", "limit"] as const) {
        if (q[key] !== undefined)
          issue([key], `"${key}" orders groups; add by, or remove "${key}"`);
      }
    }
  })
  .meta({ id: "MetricQuery" });

/** A parsed question. On a block question, metrics is empty until the block's metrics fill it. */
export type MetricQuery = Omit<z.infer<typeof metricQuerySchema>, "metrics"> & {
  metrics: string[];
};

export type QueryShape = "value" | "series" | "rows" | "block";

export function queryShape(query: Pick<MetricQuery, "grain" | "by" | "block">): QueryShape {
  if (query.block !== undefined) return "block";
  if (query.grain !== undefined) return "series";
  return query.by === undefined ? "value" : "rows";
}
