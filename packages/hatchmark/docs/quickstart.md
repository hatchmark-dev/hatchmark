# Quickstart

From an empty folder to a built page in five commands. Hatchmark needs Node.js 22.18 or later.

## 1. Install

```sh
npm install --save-dev hatchmark
```

The package holds the CLI, the JSON Schemas and these docs, all at one version.

## 2. Create a project

```sh
npx hatchmark init sales
```

`init` writes a working project with sample US orders data:

```
sales/
├─ hatchmark.yaml          # settings and data sources
├─ data/orders.csv         # sample data
├─ metrics/                # one file per metric: revenue, orders, ...
├─ dashboards/sales.yaml   # one file per page
└─ AGENTS.md               # how your coding agent should work with the project
```

It never prompts, never runs git and never installs anything, so an agent can run it the same way
you do. `--template minimal` writes the settings only.

## 3. Check it

```sh
npx hatchmark check --cwd sales
```

`check` reads every file and reports problems as diagnostics with a code, the place and a fix,
such as `HM2003`. `hatchmark explain <code>` explains one. See [diagnostics.md](diagnostics.md).

## 4. Preview while you edit

```sh
npx hatchmark dev --cwd sales --open
```

`dev` serves every dashboard locally and updates the page on every save. Errors show over the page.

## 5. Build

```sh
npx hatchmark build --cwd sales
```

`build` runs the queries and writes static HTML to `sales/dist/`, one page per dashboard, ready
for any static host. See [build.md](build.md).

## Next

- Point `hatchmark.yaml` at your own data: [project.md](project.md).
- Define what each number means, once: [metrics.md](metrics.md).
- Lay out a page: [dashboards.md](dashboards.md) and the [components](components/kpi.md).
- Every command and option: [cli.md](cli.md).
