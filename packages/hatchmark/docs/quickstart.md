# Quickstart

Hatchmark turns short YAML files into checked dashboard pages, and every command runs without
prompts so an agent can follow along.

## Install

Hatchmark is not on npm yet. Build it from the repository (Node.js 22.18+ or 23.6+, pnpm):

```sh
git clone https://github.com/superheavy-dev/hatchmark.git
cd hatchmark
pnpm install
pnpm build
alias hatchmark="node '$PWD/packages/hatchmark/dist/cli/bin.js'"
```

## Create a project

```sh
hatchmark init shop && cd shop
```

This writes a sample project: US orders data, four metrics and a `sales` dashboard. For an empty
project, see [project.md](project.md#starting-from-init---template-minimal).

## Check it

```sh
hatchmark check
```

Each problem comes with a code and a fix ([diagnostics.md](diagnostics.md)).

## Build it

```sh
hatchmark build
```

Open `dist/sales/index.html`, or put `dist/` on any static host ([build.md](build.md)).

## Preview while you edit

```sh
hatchmark dev --open
```

## Next

- [metrics.md](metrics.md): define your own numbers.
- [dashboards.md](dashboards.md) and [components](components/kpi.md): lay out pages.
