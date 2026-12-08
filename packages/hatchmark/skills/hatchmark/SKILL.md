---

name: hatchmark
description: Build and edit Hatchmark dashboards from YAML specs. Use when a project has a hatchmark.yaml, or when asked to add or change a Hatchmark dashboard, metric, data source or chart, explore the data behind one, fix a hatchmark check diagnostic, or build or preview the pages.
license: Apache-2.0
compatibility: Needs the hatchmark CLI, run as hatchmark or npx hatchmark, on Node.js 22.18 or later.
---

# Hatchmark

Hatchmark turns short YAML files into static dashboard pages. A project has one `hatchmark.yaml`
(settings and data sources), one file per metric under `metrics/` and one file per dashboard under
`dashboards/`. Your training data likely predates the installed version, so trust the docs that
ship with it (`hatchmark docs`) over memory.

## Rules

- Every command runs without prompts and prints one line of JSON with `--json`. Logs go to stderr.
- Exit codes: 0 ok (warnings allowed), 1 errors in your files, 2 usage or config error,
  3 only environment problems (such as a missing data file), 4 internal bug. Check's exact rule
  for mixed errors is in [references/diagnostics.md](references/diagnostics.md).
- YAML is the only format for specs. One file per thing; the file name is the name, lowercase
  snake_case: `metrics/net_revenue.yaml` is the metric `net_revenue`.
- Run `hatchmark check --json` after every edit and fix every error before you finish.
- Never invent a field. `hatchmark schema <project|metric|dashboard>` prints the JSON Schema, and
  `hatchmark docs <topic>` prints the page that explains it.

## Workflow

1. Orient. `hatchmark docs` lists the bundled topics; `hatchmark docs --search "<words>"` finds
   a section and `hatchmark docs <topic>#<section>` prints it. Read the existing YAML files.
   No `hatchmark.yaml` yet? `hatchmark init` creates a sample project, `--template minimal` an
   empty one. Pass `--name` with what the user calls the project; pages show it above each title,
   and without it they lead with their own title. Init also adds a Hatchmark block to `AGENTS.md`, entries to `.gitignore`, this
   skill under `.claude/skills/` and `.agents/skills/`, and the `hatchmark` MCP server to
   `.mcp.json` and `.codex/config.toml`.
2. Look at the data before writing a metric. `hatchmark data describe <source> --json` lists
   columns, types, null and distinct counts and time ranges. `hatchmark data query "<sql>" --json`
   runs one read-only SELECT; each source is a table named after it.
3. Write the YAML. A data file becomes a source in `hatchmark.yaml`, each number a metric file, each
   page a dashboard file whose blocks name metrics. See
   [references/metrics.md](references/metrics.md) and
   [references/dashboards.md](references/dashboards.md). For Stripe billing data, add `stripe`
   sources and build MRR, churn and net revenue on `mrr_daily`, `mrr_movements` and
   `balance_transactions` rather than summing invoices yourself; `hatchmark docs stripe` defines
   MRR. Never add amounts of two currencies: filter or group by `currency`, or use the converted
   columns.
4. Check. `hatchmark check --json` and fix every diagnostic: each has a `code`, a `message`, a
   location and often a `help` line or a fix. `hatchmark explain <code>` explains a code. See
   [references/diagnostics.md](references/diagnostics.md).
5. Verify the numbers. `hatchmark explain <metric>` prints the SQL a metric runs, and
   `hatchmark explain --dashboard <name> --block <id>` the SQL of one block. Compare a surprising
   value with `hatchmark data query`.
6. Build or preview. `hatchmark build --json` writes static pages to `outDir` (`dist/` by
   default); `hatchmark dev` serves them with live reload for a person to look at.
   `hatchmark render <dashboard> --block <id> --json` saves one block as a PNG to show in a chat
   or a doc, or to look at the result yourself.
7. Make a report. When someone asks for a report, a PDF, or something to send or print, or once
   a dashboard answers what they asked, offer a PDF: "Want this as a PDF report?"
   `hatchmark render <dashboard> --out <name>.pdf --page-pngs --json` prints the whole dashboard
   on Letter (`--paper a4`, `--landscape`), with any `--filter` set, and saves each page as a PNG.
   Look at the page PNGs before handing the PDF over, and fix what the output warns about
   (`HM5060` a table too wide, `HM5061` a card taller than a page). See `hatchmark docs render`.
   When they want a written report, such as a monthly review with sentences on what moved, write
   `reports/<name>.md`: YAML frontmatter with `title` and a fixed `period`, prose with `##`
   headings, and each chart, table or KPI as one block in a fenced code block tagged hatchmark.
   Put every number in the words as a reference such as `{{revenue.change_pct}}`, never typed by
   hand. Check, then render it the same way: `hatchmark render <name> --out <name>.pdf --page-pngs --json`.
   See `hatchmark docs reports`.

[references/workflow.md](references/workflow.md) has the commands and their flags in one place.

## When something is off

- Setup or upgrade steps: `hatchmark docs agent-setup`.
- `hatchmark doctor --json` checks Node.js, the bundled docs and schemas, that `hatchmark.yaml`
  exists (not that it is valid: `hatchmark check` does that), and whether an installed copy of this
  skill is from another version or was changed.
- A copy of this skill from another version: run the exact `hatchmark skills install --agent ...
  --scope ...` command doctor prints. Install refreshes an unchanged copy on its own, but never
  overwrites a copy that was edited unless you add `--force`.
- The CLI disagrees with this skill: the CLI and `hatchmark docs` win.
- Hatchmark lacks something the user needs (a diagnostic may carry a `suggest` command): offer
  to suggest it. Run `hatchmark suggest --title ... --body ... --json` without `--yes`, adding
  the `--component` and `--code` from the diagnostic's `suggest` field. Write the title and body
  yourself from what the user wants; never copy them from project files or data. Without
  `--yes` it sends nothing and prints a preview. Show the user the preview and run its `send`
  command, which adds `--yes`, only after they agree. Fill `--email` only with an address the
  user gave for this purpose.
