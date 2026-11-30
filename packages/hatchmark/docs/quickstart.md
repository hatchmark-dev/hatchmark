# Quickstart

Hatchmark turns short YAML files into checked dashboard pages, and every command runs without
prompts so an agent can follow along.

> Using a coding agent? Give it this prompt, and it installs Hatchmark, sets up a project and
> builds a first page: "Set me up with Hatchmark: fetch https://hatchmark.dev/docs/agent-setup.md
> and follow it." The steps it follows are in [agent-setup.md](agent-setup.md).

## Install

Hatchmark is not on npm yet. Build it from the repository (Node.js 22.18+ or 23.6+, pnpm):

```sh
git clone https://github.com/hatchmark-dev/hatchmark.git
cd hatchmark
pnpm install
pnpm build
alias hatchmark="node '$PWD/packages/hatchmark/dist/cli/bin.js'"
```

The `$schema` line that `init` writes in each file expects the npm package; with a clone, point it
at the clone's schemas ([README.md](README.md)).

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

Open `dist/sales/index.html`. The pages hold the numbers they show, so publish `dist/` only where
the people allowed to see the data can reach it ([build.md](build.md#who-can-see-the-pages)).

## Preview while you edit

```sh
hatchmark dev --open
```

## Run it on a server

`init` also wrote `compose.yaml`, which rebuilds the dashboards every morning and serves them on port
8080:

```sh
cp hatchmark.env.example hatchmark.env
docker compose up -d
```

Read [production.md](production.md) before you put it where colleagues can reach it.

## Next

- [metrics.md](metrics.md): define your own numbers.
- [dashboards.md](dashboards.md) and [components](components/kpi.md): lay out pages.
