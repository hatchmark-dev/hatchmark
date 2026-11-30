# Hatchmark docs

New to Hatchmark? [quickstart.md](quickstart.md) builds a first dashboard, and
[agent-setup.md](agent-setup.md) has the setup and upgrade steps for a coding agent. Start with [cli.md](cli.md) for the commands. `hatchmark docs` prints these pages from the
installed version, and `hatchmark docs --search "<words>"` searches them. Then, in the order you write the files:

- [project.md](project.md): `hatchmark.yaml` and data sources, and what to do after `init --template minimal`.
- [metrics.md](metrics.md): `metrics/<name>.yaml`: aggregate, ratio and SQL metrics, filters, formats.
- [dashboards.md](dashboards.md): `dashboards/<name>.yaml`: period, blocks, span, filters.
- [components/](components/): each block type, [kpi](components/kpi.md), [line](components/line.md), [bar](components/bar.md), [stacked](components/stacked.md), [series groups](components/groups.md), [small multiples](components/facet.md), [pie and donut](components/pie.md), [bar list](components/bar-list.md), [cohort](components/cohort.md), [scatter](components/scatter.md), [table](components/table.md), [map](components/map.md) (boundaries and region matching in [geo.md](geo.md)), [text](components/text.md), [waterfall](components/waterfall.md) and [group](components/layout.md), which lays blocks out in a row or a column.
- [reports.md](reports.md): `reports/<name>.md`: a written report in Markdown, with blocks and numbers from the same metrics.
- [build.md](build.md): `hatchmark build` and the pages it writes.
- [production.md](production.md): `hatchmark serve` in Docker next to your database: scheduled rebuilds, health checks, failure alerts.
- [render.md](render.md): `hatchmark render`, a dashboard or one block as a PNG, or a dashboard as a PDF report.
- [theme.md](theme.md): the West Coast and East Coast themes, their type and series colors, light and dark, the curated palettes and the brand logo.
- [numbers.md](numbers.md): exactly how every number is computed.
- [diagnostics.md](diagnostics.md): the diagnostic format; `hatchmark explain <code>` explains one code.
- [suggest.md](suggest.md): what `hatchmark suggest` sends with a feature suggestion, and what it never sends.
- [telemetry.md](telemetry.md): the anonymous usage data the CLI sends, the exact event, and how to turn it off.
- [benchmark.md](benchmark.md): how fast dashboards load against Evidence, Metabase and Apache Superset, and how to rerun it.

Every spec file is YAML with the `.yaml` extension ([diagnostics.md](diagnostics.md#yaml-syntax)
has the rules). `hatchmark schema <project|metric|dashboard>` prints the JSON Schema of each file
kind; the same schemas ship in the package's `schema/` directory, and a first line such as
`# yaml-language-server: $schema=../node_modules/hatchmark/schema/metric.schema.json` gives
completion and checks in editors that run the YAML language server. `hatchmark init` writes that
line in every file, pointing at `node_modules/hatchmark/schema/`. Until Hatchmark is on npm, a
project built from a clone of the repository ([quickstart.md](quickstart.md#install)) has no
`node_modules/hatchmark`, so point the line at `packages/hatchmark/schema/` in the clone instead,
as an absolute path such as
`# yaml-language-server: $schema=/home/me/hatchmark/packages/hatchmark/schema/metric.schema.json`.
