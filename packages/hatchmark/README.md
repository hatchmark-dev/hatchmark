# Hatchmark

**Open-source BI for people and agents.** Metrics and pages as code, beautiful charts, one number for your whole team.

[Website](https://hatchmark.dev) · [Quickstart](https://hatchmark.dev/docs/get-started/quickstart) · [Docs](https://hatchmark.dev/docs) · [GitHub](https://github.com/hatchmark-dev/hatchmark)

![A Hatchmark dashboard for a cloud software company: annual recurring revenue by plan, revenue against target, net revenue retention, churn and new ARR, with plan and region filters](https://raw.githubusercontent.com/hatchmark-dev/hatchmark/main/assets/readme/hero-light.jpg)

## Quickstart

Using a coding agent? Give it this prompt:

```text
Set me up with Hatchmark: fetch https://hatchmark.dev/docs/get-started/agent-setup.md and follow it.
```

Or do it yourself with Node.js 22.18 or later (23.6 or later on Node.js 23). `init` writes a sample project with US orders data, four metrics and a sales dashboard:

```sh
npx hatchmark init shop    # sample data and a dashboard
cd shop
npx hatchmark check        # find problems, each with a fix
npx hatchmark dev --open   # live preview as you edit
npx hatchmark build        # static pages in dist/
```

`hatchmark init` also sets up your agent: a Hatchmark block in `AGENTS.md`, the Hatchmark skill for Claude Code, Codex and other agents, and the Hatchmark MCP server for Claude Code and Codex.

## Why Hatchmark

- **Beautiful by default.** Every chart, map and table is designed for light and dark, desktop and phone.
- **One number for the whole team.** Each metric is defined once, and every chart, page and agent reads the same definition.
- **Everything is code.** Metrics and dashboards are short YAML files in git that your agent can write and you can review. `hatchmark check` catches mistakes before your readers do.
- **Fast.** A 24-visual dashboard is ready in 236 ms on a mid-range phone on 4G ([how we measured](https://hatchmark.dev/docs/performance/benchmark)).

## Connect your data

Postgres, MySQL and MariaDB, SQL Server (preview), SQLite, DuckDB, BigQuery, and Parquet, CSV or JSON files. Hatchmark only reads your data. See [Connect your data](https://hatchmark.dev/docs/guides/connect-your-data).

## Learn more

- [Examples](https://github.com/hatchmark-dev/hatchmark#examples): complete dashboards for SaaS, retail, payments, energy and more
- [Embed charts](https://hatchmark.dev/docs/guides/embed) in your own page with [@hatchmark/elements](https://www.npmjs.com/package/@hatchmark/elements) or [@hatchmark/react](https://www.npmjs.com/package/@hatchmark/react)
- [Command line reference](https://hatchmark.dev/docs/reference/cli)
- `hatchmark docs` prints the docs for the version you have installed

## License

[Apache License 2.0](https://github.com/hatchmark-dev/hatchmark/blob/main/LICENSE)
