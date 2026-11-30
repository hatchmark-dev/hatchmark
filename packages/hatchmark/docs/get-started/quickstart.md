# Quickstart

Build a first dashboard from sample data in a few commands.

> Using a coding agent? Give it this prompt: "Set me up with Hatchmark: fetch
> https://hatchmark.dev/docs/get-started/agent-setup.md and follow it." The steps it follows are in
> [agent-setup.md](agent-setup.md).

## Create a project

Hatchmark needs Node.js 22.18 or later (23.6 or later on Node.js 23).

```sh
mkdir shop && cd shop
npm install --save-dev --save-exact hatchmark
npx hatchmark init
```

Installing first pins the exact version in `package.json`, so everyone on the project and the
agent's MCP server, which `init` sets up, run the same one. `init` writes a sample project: US
orders data, four metrics and a `sales` dashboard. For an empty project, see
[project.md](../reference/project.md#starting-from-init---template-minimal).

The docs write commands as `hatchmark <command>`; in a project, run them as
`npx hatchmark <command>`.

## Check it

```sh
npx hatchmark check
```

Each problem comes with a code and a fix.

## Preview it

```sh
npx hatchmark dev --open
```

The page updates every time you save a file.

## Build it

```sh
npx hatchmark build
```

Open `dist/sales/index.html`. The pages hold the numbers they show, so publish `dist/` only where
the people allowed to see the data can reach it.

## Next steps

- [How Hatchmark works](concepts.md): the files and how they fit together.
- [Connect your data](../guides/connect-your-data.md): read your own file or database.
- [Define metrics](../guides/define-metrics.md): the numbers your pages show.
- [Build a dashboard](../guides/build-a-dashboard.md): turn the sample into your own page.
- [Components](../components/kpi.md): every block you can put on a page.
- [Publish dashboards](../guides/publish.md): put the pages where your team can open them.
