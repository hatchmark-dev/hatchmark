# Set up Hatchmark with an agent

These are the steps for a coding agent to set up Hatchmark for a user: install the CLI, create or
reuse a project, connect one data source and build a first checked page.

This page is published at https://hatchmark.dev/docs/agent-setup.md for the latest release. Inside a
project, `hatchmark docs agent-setup` prints the copy that matches the installed version; when the
two differ, follow the installed copy.

Run every command yourself. Ask the user only which data source to use and, for a database, to set
the variable that holds its connection string. Never invent data, file paths, table names or
credentials, and never write a password or connection string into a file.

## 1. Check the environment

```sh
node --version
```

Hatchmark needs Node.js 22.18 or later (on Node.js 23, 23.6 or later). If Node.js is missing or
older, tell the user which version is installed and stop.

If `hatchmark doctor --json` already runs and reports `"ok": true`, the CLI is installed: go to
step 3.

## 2. Install the CLI

Hatchmark is not on npm yet, so build it from the repository. This needs git and pnpm
(`corepack enable` provides pnpm if it is missing). Clone it outside the user's project:

```sh
git clone --depth 1 https://github.com/hatchmark-dev/hatchmark.git ~/.hatchmark-cli
cd ~/.hatchmark-cli && pnpm install --frozen-lockfile && pnpm --filter hatchmark build
node ~/.hatchmark-cli/packages/hatchmark/dist/cli/bin.js doctor --json
```

From here on, wherever a command says `hatchmark`, run
`node ~/.hatchmark-cli/packages/hatchmark/dist/cli/bin.js`. Shell aliases do not carry over between
your commands, so write the full path each time.

## 3. Create or reuse the project

If the user's directory already has a `hatchmark.yaml`, it is a project: skip `init` and go to
step 4.

Otherwise create one. With the user's own data, start empty:

```sh
hatchmark init <dir> --template minimal --json
```

To try Hatchmark on sample data first, drop `--template minimal`: the sample template writes US
orders data in `data/orders.csv`, four metrics and a `sales` dashboard, and its source `orders`
is already connected.

`init` never prompts and never runs git. Its JSON result lists what it wrote: `hatchmark.yaml`, a
Hatchmark block in `AGENTS.md`, the agent skill under `.claude/skills/` and `.agents/skills/`, and
the `hatchmark` MCP server in `.mcp.json` and `.codex/config.toml`. Tell the user what it wrote.
Your agent loads the skill and the MCP server only after a restart, so keep using the CLI until
then.

Run every later command from the project directory, or add `--cwd <dir>`.

## 4. Connect the data source

Ask the user which data to use. Then:

- **A file** (CSV, Parquet, JSON, a DuckDB or SQLite file): copy it under `data/` and add it to
  `sources` in `hatchmark.yaml`, such as `orders: { type: csv, path: data/orders.csv }`.
  `path` is relative to `hatchmark.yaml`.
- **A database** (PostgreSQL, MySQL, SQL Server, BigQuery): add a source with `type`, `env` and
  `table` (or `query`). `env` is the name of an environment variable, such as
  `SHOP_DATABASE_URL`. Ask the user to set that variable in the environment that runs your
  commands; never ask them to paste the connection string to you. `hatchmark docs project#database-sources`
  has every option and the connection string formats.
- **The sample data**: nothing to do; the sample template's `orders` source is connected.

Then look at the data:

```sh
hatchmark data describe <source> --json
```

It lists the columns, their types, null and distinct counts and time ranges. If it fails, fix the
source before writing anything else (see [Troubleshooting](#troubleshooting)).

## 5. Build the first page

Follow the installed skill (`.claude/skills/hatchmark/SKILL.md` or `.agents/skills/hatchmark/SKILL.md`)
to write the metrics and a dashboard for what the user asked. Trust `hatchmark docs` over memory:
`hatchmark docs --search "<words>"` finds a section. With the sample template, the `sales`
dashboard already exists.

## 6. Check that it worked

Setup is done only when both of these succeed:

```sh
hatchmark check --json
hatchmark build --json
```

`check` must exit 0 with `"error_count": 0`; warnings and notes are fine. `build` must exit 0 and
lists the pages it wrote in `pages`. A database source needs its variable set for `build`: `check`
alone passes without it.

Then get the version from `hatchmark doctor --json` (its `version` field) and tell the user,
filling in the values from the JSON results:

```text
Hatchmark setup complete
------------------------
✓ CLI <version>
✓ Project <project directory>
✓ Source <source name> connected
✓ hatchmark check: 0 errors
✓ Built <path of each page, such as dist/sales/index.html>

Restart your agent to load the Hatchmark skill and MCP server.
Preview the pages with: hatchmark dev --open
```

If a step fails, show the lines that passed, then the failing step with the diagnostic's `code`,
`message` and `help` line, such as `✗ hatchmark check: HM2010 data file not found` followed by
its help. `hatchmark explain <code>` explains any code. Fixing the cause and running the step
again is fine.

## Troubleshooting

The diagnostics setup runs into most often ([diagnostics.md](diagnostics.md) has the format):

- `HM0004` from `init`: the directory already has files `init` would write. Use another directory,
  or reuse the project if it has a `hatchmark.yaml`.
- `HM2010`: a source's `path` points at no file. Paths are relative to `hatchmark.yaml`.
- `HM2018` or `HM2015`: a metric names a column the data does not have, or the data cannot be
  read. Compare with `hatchmark data describe <source> --json`.
- `HM2040`: the variable a database source names in `env` is not set. Ask the user to set it.
- `HM2041`: the database cannot be reached with that connection string. Its message gives the
  driver's reason; ask the user to check the string and network access.
