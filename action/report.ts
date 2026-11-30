export interface Diagnostic {
  code: string;
  severity: "error" | "warning" | "note";
  message: string;
  file?: string;
  range?: { start: { line: number; column: number }; end: { line: number; column: number } };
  help?: string;
}

export interface Report {
  ok: boolean;
  error_count: number;
  warning_count: number;
  diagnostics: Diagnostic[];
}

export interface BuiltBlock {
  id: string;
  type: string;
  digest: string;
}

export interface BuildReport extends Report {
  pages?: { dashboard: string; blocks?: BuiltBlock[] }[];
}

export interface Chart {
  dashboard: string;
  block: string;
  status: "changed" | "added";
}

export interface ChartDiff {
  charts: Chart[];
  removed: { dashboard: string; block: string }[];
}

export interface Rendered {
  chart: Chart;
  before?: string;
  after?: string;
  error?: string;
}

export const MAX_ANNOTATIONS = 50;
export const MAX_RENDERS = 10;

const UNRENDERED_TYPES = new Set(["text"]);

function escapeData(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapeProperty(text: string): string {
  return escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

const COMMAND = { error: "error", warning: "warning", note: "notice" } as const;

export function annotations(
  diagnostics: readonly Diagnostic[],
  dir: string,
  changed: ReadonlySet<string>,
): string[] {
  const located = diagnostics
    .filter((d) => d.severity !== "note")
    .map((d) => ({
      d,
      file: d.file === undefined ? undefined : dir === "" ? d.file : `${dir}/${d.file}`,
    }));
  const ordered = [
    ...located.filter((l) => l.file !== undefined && changed.has(l.file)),
    ...located.filter((l) => l.file === undefined || !changed.has(l.file)),
  ];
  return ordered.slice(0, MAX_ANNOTATIONS).map(({ d, file }) => {
    const props: string[] = [];
    if (file !== undefined) {
      props.push(`file=${escapeProperty(file)}`);
      if (d.range) {
        props.push(`line=${d.range.start.line}`, `col=${d.range.start.column}`);
        if (d.range.end.line !== d.range.start.line) props.push(`endLine=${d.range.end.line}`);
      }
    }
    props.push(`title=${escapeProperty(`Hatchmark ${d.code}`)}`);
    const text = d.help ? `${d.message}\n${d.help}` : d.message;
    return `::${COMMAND[d.severity]} ${props.join(",")}::${escapeData(text)}`;
  });
}

function blocksOf(build: BuildReport | undefined): Map<string, BuiltBlock & { dashboard: string }> {
  const out = new Map<string, BuiltBlock & { dashboard: string }>();
  for (const page of build?.pages ?? []) {
    for (const block of page.blocks ?? []) {
      if (UNRENDERED_TYPES.has(block.type)) continue;
      out.set(`${page.dashboard}\0${block.id}`, { ...block, dashboard: page.dashboard });
    }
  }
  return out;
}

export function diffCharts(base: BuildReport | undefined, head: BuildReport): ChartDiff {
  const before = blocksOf(base);
  const after = blocksOf(head);
  const charts: Chart[] = [];
  for (const [key, block] of after) {
    const old = before.get(key);
    if (old?.digest === block.digest) continue;
    charts.push({
      dashboard: block.dashboard,
      block: block.id,
      status: old === undefined ? "added" : "changed",
    });
  }
  const removed = [...before]
    .filter(([key]) => !after.has(key))
    .map(([, b]) => ({ dashboard: b.dashboard, block: b.id }));
  return { charts, removed };
}

export function marker(dir: string): string {
  return `<!-- hatchmark-action:${dir || "."} -->`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function counts(report: Report): string {
  if (report.error_count === 0 && report.warning_count === 0) return "no problems";
  return [
    report.error_count > 0 ? plural(report.error_count, "error") : undefined,
    report.warning_count > 0 ? plural(report.warning_count, "warning") : undefined,
  ]
    .filter(Boolean)
    .join(", ");
}

const MAX_NAMES = 30;

function html(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function code(text: string): string {
  return `<code>${html(text)}</code>`;
}

function chartName(chart: { dashboard: string; block: string }): string {
  return `${code(chart.dashboard)} · ${code(chart.block)}`;
}

function names(charts: readonly { dashboard: string; block: string }[]): string {
  const shown = charts.slice(0, MAX_NAMES).map(chartName).join(", ");
  return charts.length > MAX_NAMES ? `${shown} and ${charts.length - MAX_NAMES} more` : shown;
}

function problems(report: Report, dir: string): string[] {
  const all = report.diagnostics.filter((d) => d.severity !== "note");
  const lines = all.slice(0, 20).map((d) => {
    const at = d.file
      ? `${code(`${dir ? `${dir}/` : ""}${d.file}${d.range ? `:${d.range.start.line}` : ""}`)} `
      : "";
    return `- ${at}<b>${html(d.code)}</b> ${html(d.message.replaceAll("\n", " "))}`;
  });
  if (all.length > 20) lines.push(`- and ${all.length - 20} more in the run log`);
  return lines;
}

function image(url: string | undefined, alt: string): string {
  return url === undefined ? "" : `<img src="${html(url)}" alt="${alt}" width="420">`;
}

export interface CommentInput {
  dir: string;
  check: Report;
  build: BuildReport | undefined;
  diff: ChartDiff | undefined;
  rendered: Rendered[];
  baseSha?: string;
  headSha?: string;
  baseUnavailable?: string;
  imagesMissing?: string;
}

export function commentBody(input: CommentInput): string {
  const { dir, check, build, diff, rendered, baseUnavailable, imagesMissing } = input;
  const lines = [marker(dir), `### Hatchmark${dir ? ` · ${code(dir)}` : ""}`, ""];
  lines.push(`**Check:** ${check.ok ? "passed" : "failed"}, ${counts(check)}`);
  if (build === undefined) lines.push("**Build:** skipped, check failed");
  else {
    const pages = build.pages?.length ?? 0;
    lines.push(
      build.ok
        ? `**Build:** passed, ${plural(pages, "dashboard")}${build.warning_count > 0 ? `, ${counts(build)}` : ""}`
        : `**Build:** failed, ${counts(build)}`,
    );
  }
  const failed = !check.ok ? check : build && !build.ok ? build : undefined;
  if (failed) lines.push("", ...problems(failed, dir));
  if (diff === undefined) return `${lines.join("\n")}\n`;

  lines.push("");
  if (baseUnavailable !== undefined) {
    lines.push(
      `The base branch couldn't be built (${html(baseUnavailable)}), so there is nothing to compare against. Here are the pull request's charts without before images.`,
      "",
    );
  }
  if (diff.charts.length === 0 && diff.removed.length === 0) {
    lines.push("No chart changed.");
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    baseUnavailable !== undefined
      ? `**${plural(diff.charts.length, "chart")}**`
      : `**${plural(diff.charts.length, "chart")} changed**${diff.removed.length > 0 ? `, ${diff.removed.length} removed` : ""}`,
  );
  if (imagesMissing !== undefined) lines.push("", imagesMissing);
  for (const r of rendered) {
    const { status } = r.chart;
    const fresh = status === "added" && baseUnavailable === undefined;
    lines.push("", `#### ${chartName(r.chart)}${fresh ? " (new)" : ""}`);
    if (r.error) {
      lines.push("", `Couldn't render this chart: ${html(r.error)}`);
      continue;
    }
    if (imagesMissing !== undefined) continue;
    const before =
      status === "changed"
        ? image(r.before, "Before")
        : baseUnavailable !== undefined
          ? "_no base build_"
          : "_new chart_";
    lines.push(
      "",
      "| Before | After |",
      "| --- | --- |",
      `| ${before} | ${image(r.after, "After")} |`,
    );
  }
  const unshown = diff.charts.slice(rendered.length);
  if (unshown.length > 0) {
    lines.push(
      "",
      `${rendered.length > 0 ? "Not drawn here, " : ""}${plural(unshown.length, rendered.length > 0 ? "more chart" : "chart")}: ${names(unshown)}.`,
    );
  }
  if (diff.removed.length > 0 && baseUnavailable === undefined) {
    lines.push("", `Removed: ${names(diff.removed)}.`);
  }
  if (input.baseSha && input.headSha) {
    lines.push(
      "",
      `<sub>Light theme at 1280 px, the page's default filters. Before: the base, ${input.baseSha.slice(0, 7)}. After: this pull request at ${input.headSha.slice(0, 7)}, merged into the base.</sub>`,
    );
  }
  return `${lines.join("\n")}\n`;
}
