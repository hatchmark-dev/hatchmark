import { withheldText } from "@hatchmark/render/chart.js";
import type { KpiData } from "../compiler/index.js";
import { type PageData, resolvePageState } from "../compiler/page-state.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import type { Filter, Project, RangeSpec } from "../spec/index.js";
import { rangeKey } from "../spec/units.js";
import type { QueryAnswer } from "./answer.js";
import { answerFromPage, parseMetricQuery } from "./index.js";
import type { MetricQuery } from "./schema.js";
import { answerText } from "./text.js";

export const PAGE_ANSWERS_FORMAT_VERSION = "1";

/** A page state in query terms: every field set, as query_metric takes it. */
export interface PageStateQuery {
  range?: RangeSpec;
  filters?: Filter[];
  segments?: string[];
}

export interface PageAnswer {
  dashboard: string;
  block: string;
  /** The block's metrics. */
  metrics: string[];
  /** The state the answer reads, with the page's defaults filled in. */
  state: PageStateQuery;
  /** The fields of state that hold the page's default, which a question may leave out. */
  defaults: (keyof PageStateQuery)[];
  answer: QueryAnswer;
  text: string;
}

export interface PageAnswers {
  format_version: typeof PAGE_ANSWERS_FORMAT_VERSION;
  answers: PageAnswer[];
  /** KPI blocks in states the page shows that got no answer, with the reason. */
  unanswered: {
    dashboard: string;
    block: string;
    state: PageStateQuery;
    diagnostics: Diagnostic[];
  }[];
}

interface Variant {
  params: URLSearchParams;
  asked: PageStateQuery;
  state: PageStateQuery;
  defaults: (keyof PageStateQuery)[];
  /** Why the state has no answer in query terms. */
  refused?: string;
}

function variants(project: Project, page: PageData): Variant[] {
  const { data, segments } = page;
  const spec = project.dashboards.get(data.name)?.spec;
  const own = spec?.filters ?? [];
  const period = data.periodFilter;
  const picker = own.find((f) => f.type === "period");
  const ranges: { key?: string; range?: RangeSpec; isDefault: boolean }[] =
    period === undefined || picker?.type !== "period"
      ? [{ isDefault: true }]
      : period.options.flatMap((o) => {
          const range = picker.options.find((r) => rangeKey(r) === o.key);
          return range === undefined
            ? []
            : [{ key: o.key, range, isDefault: o.key === period.selected }];
        });
  const selects = (data.selectFilters ?? []).flatMap((select) => {
    const column = own.find((f) => f.type === "select" && f.id === select.id);
    const choices = segments?.selects?.find((s) => s.id === select.id);
    return column?.type === "select" && choices !== undefined
      ? [
          {
            id: select.id,
            column: column.column,
            multiple: select.multiple,
            selected: select.selected,
            options: choices.options,
          },
        ]
      : [];
  });
  const filterOf = (column: string, value: string | number | boolean): Filter => ({
    column,
    op: "eq",
    value,
  });
  const shownBy = selects.map((s): Filter[] => {
    const values = s.options.filter((o) => s.selected.includes(o.key)).map((o) => o.value);
    if (values.length === 0 || values.length !== s.selected.length) return [];
    return s.multiple
      ? [{ column: s.column, op: "in", values }]
      : [filterOf(s.column, values[0] as string | number | boolean)];
  });
  const shownFilters = shownBy.flat();
  const segmentFilter = data.segmentFilter;
  const on = segmentFilter?.selected ?? [];
  const choices: {
    params: [string, string][];
    filters?: Filter[];
    segments?: string[];
    refused?: string;
  }[] = [{ params: [] }];
  const columnOf = (select: { column: string }) => select.column.toLowerCase();
  selects.forEach((select, i) => {
    if (select.multiple) return;
    const sharing = selects.filter((s) => s !== select && columnOf(s) === columnOf(select));
    for (const option of select.options) {
      if (select.selected.length === 1 && select.selected[0] === option.key) continue;
      choices.push({
        params: [[select.id, option.key]],
        filters: shownBy.flatMap((shown, j) =>
          j === i ? [filterOf(select.column, option.value)] : shown,
        ),
        ...(sharing.length > 0
          ? {
              refused: `select "${select.id}" filters column "${select.column}" as select "${sharing[0]?.id}" does, so a query's filters can't name which one changed`,
            }
          : {}),
      });
    }
  });
  if (segmentFilter !== undefined) {
    for (const { name } of segmentFilter.options) {
      if (on.includes(name)) continue;
      const names = [...on, name];
      choices.push({ params: [[segmentFilter.id, names.join(",")]], segments: names });
    }
  }
  return ranges.flatMap(({ key, range, isDefault }) =>
    choices.map((choice) => {
      const params = new URLSearchParams(choice.params);
      if (key !== undefined && !isDefault && period !== undefined) params.set(period.id, key);
      const filters = choice.filters ?? (shownFilters.length > 0 ? shownFilters : undefined);
      const segmentNames = choice.segments ?? (on.length > 0 ? on : undefined);
      return {
        params,
        asked: {
          ...(isDefault || range === undefined ? {} : { range }),
          ...(choice.filters ? { filters: choice.filters } : {}),
          ...(choice.segments ? { segments: choice.segments } : {}),
        },
        state: {
          ...(range === undefined ? {} : { range }),
          ...(filters === undefined ? {} : { filters }),
          ...(segmentNames === undefined ? {} : { segments: segmentNames }),
        },
        defaults: [
          ...(isDefault ? (["range"] as const) : []),
          ...(choice.filters ? [] : (["filters"] as const)),
          ...(choice.segments ? [] : (["segments"] as const)),
        ],
        ...(choice.refused === undefined ? {} : { refused: choice.refused }),
      };
    }),
  );
}

/**
 * Answers for every KPI block of the built pages, in every period preset, single select value and
 * added segment the page offers, read from the data the pages embed (answerFromPage): no query runs.
 */
export function pageAnswers(project: Project, pages: readonly PageData[]): PageAnswers {
  const out: PageAnswers = {
    format_version: PAGE_ANSWERS_FORMAT_VERSION,
    answers: [],
    unanswered: [],
  };
  for (const page of pages) {
    const { data } = page;
    const kpis = data.blocks.filter((b): b is KpiData => b.type === "kpi");
    if (kpis.length === 0) continue;
    for (const variant of variants(project, page)) {
      if (variant.refused !== undefined) {
        const refusal: Diagnostic = {
          code: "HM0002",
          severity: "error",
          message: variant.refused,
          docs: docsCommand("HM0002"),
        };
        for (const block of kpis) {
          out.unanswered.push({
            dashboard: data.name,
            block: block.id,
            state: variant.state,
            diagnostics: [refusal],
          });
        }
        continue;
      }
      const resolved = resolvePageState(page, variant.params);
      for (const block of kpis) {
        const fail = (diagnostics: Diagnostic[]) =>
          out.unanswered.push({
            dashboard: data.name,
            block: block.id,
            state: variant.state,
            diagnostics,
          });
        if ("problem" in resolved) {
          fail([
            {
              code: resolved.problem.code,
              severity: "error",
              message: resolved.problem.message,
              docs: docsCommand(resolved.problem.code),
            },
          ]);
          continue;
        }
        const shown = resolved.data.blocks.find((b) => b.id === block.id);
        const withheld = [
          ...(shown?.type === "kpi" && shown.presetOnly === true ? [shown.singleOnly] : []),
          ...Object.values(shown?.titleValues ?? {}).flatMap((v) =>
            v.presetOnly === true ? [v.singleOnly] : [],
          ),
        ];
        if (withheld.length > 0) {
          fail([
            {
              code: "HM0002",
              severity: "error",
              message: `the page shows no value for block "${block.id}" in this state: ${withheldText(withheld[0])}`,
              docs: docsCommand("HM0002"),
            },
          ]);
          continue;
        }
        const parsed = parseMetricQuery({
          dashboard: data.name,
          block: block.id,
          ...variant.asked,
        });
        if (parsed.query === undefined) {
          fail(parsed.diagnostics);
          continue;
        }
        const query: MetricQuery = parsed.query;
        const { answer, diagnostics } = answerFromPage(project, query, resolved.data);
        if (answer === undefined || diagnostics.some((d) => d.severity === "error")) {
          fail(diagnostics);
          continue;
        }
        out.answers.push({
          dashboard: data.name,
          block: block.id,
          metrics: [block.metric],
          state: variant.state,
          defaults: variant.defaults,
          answer,
          text: answerText(answer),
        });
      }
    }
  }
  return out;
}
