# Hatchmark docs

`hatchmark docs <topic>` prints a page for the installed version, and `hatchmark docs --search
"<words>"` finds sections. The same pages are at https://hatchmark.dev/docs.

## Get started

- [quickstart.md](get-started/quickstart.md): install, create a sample project and build it.
- [agent-setup.md](get-started/agent-setup.md): the setup and upgrade steps a coding agent follows.
- [concepts.md](get-started/concepts.md): how projects, sources, metrics and dashboards fit together.

## Guides

Task by task, in plain steps.

- [connect-your-data.md](guides/connect-your-data.md): add a file or database table as a source.
- [posthog.md](guides/posthog.md): chart PostHog events with a HogQL query.
- [stripe.md](guides/stripe.md): MRR, churn and net revenue from a Stripe account, and how MRR is defined.
- [dlt.md](guides/dlt.md): load data from SaaS tools into DuckDB or Parquet with dlt.
- [define-metrics.md](guides/define-metrics.md): an amount, a count and a rate, checked and tested.
- [build-a-dashboard.md](guides/build-a-dashboard.md): from metrics to a page with filters.
- [publish.md](guides/publish.md): build the pages and publish them behind your access control.
- [production.md](guides/production.md): `hatchmark serve` in Docker, with scheduled rebuilds.
- [embed.md](guides/embed.md): a dashboard's charts in your own page, React or Next.js app.
- [github-action.md](guides/github-action.md): check and build every pull request, with each changed chart before and after.
- [export.md](guides/export.md): a chart as a PNG, or a dashboard as a PDF.
- [reports.md](guides/reports.md): a written report in Markdown.
- [theme.md](guides/theme.md): the theme, series colours, palettes and the brand logo.

## Components

One page per block type, each with an example, its options and its checks:
[kpi](components/kpi.md), [line](components/line.md), [bar](components/bar.md),
[stacked](components/stacked.md), [series groups](components/groups.md),
[small multiples](components/facet.md), [pie and donut](components/pie.md),
[bar list](components/bar-list.md), [scatter](components/scatter.md),
[table](components/table.md), [map](components/map.md), [cohort](components/cohort.md),
[text](components/text.md), [waterfall](components/waterfall.md),
[funnel](components/funnel.md), [heatmap](components/heatmap.md) and
[group](components/layout.md).

## Reference

Every field and option, complete.

- [project.md](reference/project.md): `hatchmark.yaml`.
- [sources.md](reference/sources.md): every data source type and option.
- [metrics.md](reference/metrics.md): `metrics/<name>.yaml`.
- [dashboards.md](reference/dashboards.md): `dashboards/<name>.yaml`: period, blocks and filters.
- [numbers.md](reference/numbers.md): exactly how every number is computed.
- [geo.md](reference/geo.md): map boundaries and region matching.
- [cli.md](reference/cli.md): every command and option.
- [build.md](reference/build.md): `hatchmark build` and the pages it writes.
- [render.md](reference/render.md): a dashboard or a block as a PNG, or a PDF report.
- [api.md](reference/api.md): the read-only JSON API `hatchmark serve` answers beside the pages.
- [embed.md](reference/embed.md): the chart elements, React components and server rendering.
- [diagnostics.md](reference/diagnostics.md): the diagnostic format. `hatchmark explain <code>` explains one code.
- [suggest.md](reference/suggest.md): what `hatchmark suggest` sends.
- [telemetry.md](reference/telemetry.md): the anonymous usage data the CLI sends, and how to turn it off.
- [benchmark.md](performance/benchmark.md): load times against Evidence, Metabase and Apache Superset.

## Editor completion

Spec files are YAML with the `.yaml` extension ([diagnostics.md](reference/diagnostics.md#yaml-syntax)).
`hatchmark schema <project|metric|dashboard>` prints each file's JSON Schema, also shipped in the
package's `schema/` directory. `hatchmark init` writes a first line such as
`# yaml-language-server: $schema=../node_modules/hatchmark/schema/metric.schema.json` in every
file, which editors resolve once the project installs `hatchmark`.
