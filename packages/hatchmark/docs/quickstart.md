# Quickstart

This page takes you from nothing to a built dashboard: install the CLI, create the sample project,
check it, build it, and preview it while you edit. Every command runs without prompts, so an AI
coding agent can follow the same steps.

## Install

Hatchmark is not published to npm yet. Build the CLI from the repository; it needs Node.js 22.18 or
later on the 22 line, or 23.6 or later, and pnpm:

```sh
git clone https://github.com/superheavy-dev/hatchmark.git
cd hatchmark
pnpm install
pnpm build
alias hatchmark="node $PWD/packages/hatchmark/dist/cli/bin.js"
```

`hatchmark doctor` checks that this machine can run Hatchmark.

## Create a project

```sh
hatchmark init shop && cd shop
```

`init` writes a complete sample project: `hatchmark.yaml`, US orders data in `data/orders.csv`, four
metrics under `metrics/`, the `sales` dashboard in `dashboards/sales.yaml`, and a Hatchmark block in
`AGENTS.md`. `hatchmark init --template minimal` writes an empty project instead; see
[project.md](project.md#starting-from-init---template-minimal) for the steps from there.

## Check it

```sh
hatchmark check
```

`check` reads every YAML file and reports problems as diagnostics with a code, the place and a fix
([diagnostics.md](diagnostics.md)). `hatchmark explain <code>` explains one code.

## Build it

```sh
hatchmark build
```

`build` runs every dashboard's queries in DuckDB and writes one static HTML page per dashboard to
`dist/`. Open `dist/sales/index.html` in a browser, or put `dist/` on any static host. See
[build.md](build.md).

## Preview while you edit

```sh
hatchmark dev --open
```

`dev` serves every dashboard locally and updates the page on every save. See [cli.md](cli.md#dev).

## Next

- Define your own numbers in [metrics.md](metrics.md).
- Lay out pages in [dashboards.md](dashboards.md) with the [components](components/kpi.md).
- `hatchmark docs` prints these pages from the installed version, and
  `hatchmark docs --search "<words>"` searches them.
