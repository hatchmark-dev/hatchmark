# Quickstart

Build a first dashboard from sample data in five commands.

> Using a coding agent? Give it this prompt: "Set me up with Hatchmark: fetch
> https://hatchmark.dev/docs/get-started/agent-setup.md and follow it." The steps it follows are in
> [agent-setup.md](agent-setup.md).

## Install

Hatchmark is not on npm yet. Build it from the repository (Node.js 22.18+ or 23.6+, pnpm):

```sh
git clone https://github.com/hatchmark-dev/hatchmark.git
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
project, see [project.md](../reference/project.md#starting-from-init---template-minimal).

## Check it

```sh
hatchmark check
```

Each problem comes with a code and a fix.

## Preview it

```sh
hatchmark dev --open
```

The page updates every time you save a file.

## Build it

```sh
hatchmark build
```

Open `dist/sales/index.html`. The pages hold the numbers they show, so publish `dist/` only where
the people allowed to see the data can reach it.

## Next steps

- [How Hatchmark works](concepts.md): the files and how they fit together.
- [Connect your data](../guides/connect-your-data.md): read your own file or database.
- [Define metrics](../guides/define-metrics.md): the numbers your pages show.
- [Build a dashboard](../guides/build-a-dashboard.md): turn the sample into your own page.
- [Components](../components/kpi.md): every block you can put on a page.
- [Production](../guides/production.md): rebuild on a schedule with `hatchmark serve` in Docker.
