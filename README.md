<p align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/hatchmark-lockup-stacked-dark.svg">
    <img alt="Hatchmark" src="assets/brand/hatchmark-lockup-stacked-light.svg" width="164" height="128">
  </picture>
</p>

<h3 align="center">Open-source BI for people and agents.</h3>

<p align="center">
  Beautiful charts, one number for your whole team.
  <br>
  <br>
  <a href="https://hatchmark.dev/docs/get-started/quickstart">Quickstart</a>
  ·
  <a href="https://hatchmark.dev/docs">Docs</a>
  ·
  <a href="#examples">Examples</a>
  ·
  <a href="https://hatchmark.dev">Website</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.jpg">
    <img alt="A Hatchmark dashboard for an online store: revenue, orders, conversion and average order value, revenue by channel, the checkout funnel, top products and orders by state" src="assets/readme/hero-light.jpg">
  </picture>
</p>

## Quickstart

Using a coding agent? Give it this prompt:

```text
Set me up with Hatchmark: fetch https://hatchmark.dev/docs/get-started/agent-setup.md and follow it.
```

It installs Hatchmark, asks which data to use, and builds a first checked page.

Or do it yourself with Node.js 22.18 or later (23.6 or later on Node.js 23). `init` writes a sample project with US orders data, four metrics and a sales dashboard:

```sh
mkdir shop && cd shop
npm install --save-dev --save-exact hatchmark
npx hatchmark init         # sample data and a dashboard
npx hatchmark check        # find problems, each with a fix
npx hatchmark dev --open   # live preview as you edit
```

The preview keeps running and updates every time you save a file. Stop it with Ctrl+C, then build the pages:

```sh
npx hatchmark build        # static pages in dist/
```

`hatchmark init` also sets up your agent: a Hatchmark block in `AGENTS.md`, the Hatchmark skill for Claude Code, Codex and other agents, and the Hatchmark MCP server for Claude Code and Codex. See the [quickstart](https://hatchmark.dev/docs/get-started/quickstart) and [agent setup](https://hatchmark.dev/docs/get-started/agent-setup).

## Why Hatchmark

- **Beautiful by default.** Every chart, map and table is carefully designed, in light and dark, on desktop and phone. Your pages look finished without design work.
- **One number for the whole team.** Each metric is defined once, and every chart, page and agent reads the same definition, so revenue means the same thing everywhere.
- **Everything is code.** Metrics and dashboards are short YAML files in git that your agent can write and you can review. `hatchmark check` catches mistakes before your readers do.
- **Fast.** Pages are ready the moment they open, even on a phone:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/benchmark-dark.png">
    <img alt="Bar chart of dashboard-ready time on a 24-visual dashboard: Hatchmark 236 ms, Metabase 4.96 s, Evidence 5.48 s, Apache Superset 7.78 s" src="assets/readme/benchmark-light.png" width="640">
  </picture>
</p>

<p align="center">
  <i>Dashboard-ready time for the same 24-visual dashboard built in each tool, on a simulated mid-range phone on 4G: the later of the median first paint and the median time until all 24 visuals show the right numbers, 7 runs each.<br><a href="https://hatchmark.dev/docs/performance/benchmark">How we measured</a> · <a href="bench/">Run it yourself</a></i>
</p>

## Examples

Complete dashboards for different kinds of business, each a project in [`examples/`](examples/) with a prompt you can give your agent to build it again.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="https://components.hatchmark.dev/examples/northwind-cloud/revenue/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="assets/readme/example-northwind-cloud-dark.jpg">
          <img alt="Northwind Cloud dashboard" src="assets/readme/example-northwind-cloud-light.jpg">
        </picture>
      </a>
      <br>
      <b>Northwind Cloud</b><br>
      SaaS revenue and retention: ARR, net revenue retention, cohorts<br>
      <a href="https://components.hatchmark.dev/examples/northwind-cloud/revenue/">Live dashboard</a> · <a href="examples/northwind-cloud/">Source</a>
    </td>
    <td width="50%" valign="top">
      <a href="https://components.hatchmark.dev/examples/juniper-co/online_store/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="assets/readme/example-juniper-co-dark.jpg">
          <img alt="Juniper &amp; Co. dashboard" src="assets/readme/example-juniper-co-light.jpg">
        </picture>
      </a>
      <br>
      <b>Juniper &amp; Co.</b><br>
      Online store: revenue, conversion, the checkout funnel, orders by state<br>
      <a href="https://components.hatchmark.dev/examples/juniper-co/online_store/">Live dashboard</a> · <a href="examples/juniper-co/">Source</a>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://components.hatchmark.dev/examples/meridian-pay/global_payments/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="assets/readme/example-meridian-pay-dark.jpg">
          <img alt="Meridian Pay dashboard" src="assets/readme/example-meridian-pay-light.jpg">
        </picture>
      </a>
      <br>
      <b>Meridian Pay</b><br>
      Global payments: volume, authorization and chargeback rates by country<br>
      <a href="https://components.hatchmark.dev/examples/meridian-pay/global_payments/">Live dashboard</a> · <a href="examples/meridian-pay/">Source</a>
    </td>
    <td width="50%" valign="top">
      <a href="https://components.hatchmark.dev/examples/grid-report/power-mix/">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="assets/readme/example-grid-report-dark.jpg">
          <img alt="The Grid Report dashboard" src="assets/readme/example-grid-report-light.jpg">
        </picture>
      </a>
      <br>
      <b>The Grid Report</b><br>
      America's power mix, from public U.S. Energy Information Administration data<br>
      <a href="https://components.hatchmark.dev/examples/grid-report/power-mix/">Live dashboard</a> · <a href="examples/grid-report/">Source</a>
    </td>
  </tr>
</table>

More: [Harbor Hotels](https://components.hatchmark.dev/examples/harbor-hotels/portfolio/) (hotel portfolio), [Ridgeline Freight](https://components.hatchmark.dev/examples/ridgeline-freight/operations/) (freight operations), [Cedar Valley Health](https://components.hatchmark.dev/examples/cedar-valley-health/capacity/) (hospital capacity) and [The Ledger](https://components.hatchmark.dev/examples/the-ledger/job-market/) (the US job market, from public BLS data).

## Connect your data

Postgres, MySQL and MariaDB, SQL Server (preview), SQLite, DuckDB, BigQuery, and Parquet, CSV or JSON files. Hatchmark itself only reads your data and never writes to it. For a database, connect it with a [user that may only read](https://hatchmark.dev/docs/reference/sources#database-sources). See [Connect your data](https://hatchmark.dev/docs/guides/connect-your-data).

## Publish

`hatchmark build` writes static pages you can put on any host. The pages hold the numbers they show, so publish them where only the right people can reach them. To rebuild on a schedule inside your own network, run `hatchmark serve` in Docker; see [Run in production](https://hatchmark.dev/docs/guides/production). To have Hatchmark host your team's dashboards, see [hatchmark.dev](https://hatchmark.dev).

## Documentation

- [Quickstart](https://hatchmark.dev/docs/get-started/quickstart) and [How Hatchmark works](https://hatchmark.dev/docs/get-started/concepts)
- Guides: [Define metrics](https://hatchmark.dev/docs/guides/define-metrics), [Build a dashboard](https://hatchmark.dev/docs/guides/build-a-dashboard), [Publish dashboards](https://hatchmark.dev/docs/guides/publish)
- [Components](https://hatchmark.dev/docs/components/kpi): every chart, map and table you can put on a page
- [Command line](https://hatchmark.dev/docs/reference/cli) and the rest of the [reference](https://hatchmark.dev/docs/reference/project)

The same docs ship with the CLI: `hatchmark docs` prints the version you have installed.

## Contributing

Bug reports and feature requests are welcome as [GitHub issues](https://github.com/hatchmark-dev/hatchmark/issues). See [CONTRIBUTING.md](CONTRIBUTING.md) for how we handle them and how to build Hatchmark from source.

## License

Hatchmark is licensed under the [Apache License 2.0](LICENSE).
