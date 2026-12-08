# Contributing to Hatchmark

Hatchmark is open source under the [Apache License 2.0](LICENSE), but it is not open to outside code contributions for now.

## Issues are welcome

Bug reports and feature requests are welcome. Please open a [GitHub issue](https://github.com/hatchmark-dev/hatchmark/issues) and include what you expected, what happened, and the smallest spec or steps that reproduce it.

## Pull requests

Source files are TypeScript: `pnpm lint` rejects any tracked `.js`, `.mjs` or `.cjs` file, since Node runs `.ts` files directly.

Docs pages follow the page model in [docs/STYLE.md](docs/STYLE.md).

Pull requests from outside contributors will be closed without review. This is not a judgment of the change; we are not set up to accept outside code yet.

If this policy changes, outside contributions will require signing a Contributor License Agreement (CLA) before they can be merged. This file will be updated when that happens.

## Working on Hatchmark

This section is for people who build Hatchmark from source.

### Repository layout

```
packages/
├─ hatchmark/   # the published package: CLI, schemas, renderer, diagnostics and docs
├─ elements/    # published: <hatchmark-chart> and <hatchmark-scope>, and the script serve hands out
├─ react/       # published: React components on top of the elements
└─ preview/     # private: per-pull-request component preview gallery
```

Hatchmark ships as one npm package, `hatchmark`, so a user installs one thing and the CLI, the schemas and the bundled docs always share one version. `@hatchmark/elements` and `@hatchmark/react` are separate packages so an app that embeds charts installs only the renderer, never the CLI or DuckDB; they are released together with `hatchmark` at the same version (a test fails when the versions differ), and publishing a GitHub release publishes all three to npm from `.github/workflows/release.yml`, pinning React's dependency on the elements to that version. `NPM_PACKAGES` in that workflow lists the packages a release publishes. Modules inside it (`spec`, `diagnostics`, `compiler`, `cli`) keep their own directories. The repository is a pnpm workspace so that code which must stay separate later, such as the browser runtime or the agent benchmark, can live beside it as its own package.

### Development

Requires Node.js 22.18 or later on the 22 line, or 23.6 or later (the first releases that run TypeScript without flags), and pnpm (the version is pinned in `package.json`).

```sh
pnpm install
pnpm lint        # Biome: lint and format check
pnpm format      # apply formatting and safe lint fixes
pnpm typecheck
pnpm build
pnpm test        # Vitest
```

To try a change, run the CLI from the clone with `node packages/hatchmark/dist/cli/bin.js`. `init` and `skills install` then point the MCP server at that path.

On every pull request CI runs lint, typecheck with build, the docs build, the workerd check, the component preview and a quick test suite on Node 22 and the current LTS: every test file that takes under ten seconds in CI (`pnpm test:quick`). The merge queue runs the full suite on both Node versions, the browser job, the database job (which also runs the SQL Server and object-storage suites) and the Docker jobs, so nothing reaches main without them. To get the full results on a pull request before it is queued, run the CI workflow on its branch from the Actions tab or with `gh workflow run ci.yml --ref <branch>`.

Adversarial test files (`*adversarial*`) keep their long sweeps behind `HM_SWEEP=full`. The Adversarial sweeps workflow runs every one of them in that mode each night at 18:00 UTC; a failing file turns the run red. Run it on a branch with `gh workflow run adversarial.yml --ref <branch>`.

#### Test shards

The full suite splits the Vitest files across three jobs per Node version, balancing them by the durations in `scripts/test-durations.json`; a file missing from it counts as one second. Every shard job uploads its Vitest results as a `test-results-<job>-<shard>` artifact, so refresh the durations from a recent green merge-queue run when a shard grows much longer than the others:

```sh
gh run download <run-id> --pattern 'test-results-*' --dir .durations
pnpm test:durations .durations
```

Without an argument, `pnpm test:durations` reads the results of your last local `pnpm test` instead, which are slower or faster than CI's runners.

#### JSON Schemas

`packages/hatchmark/schema/*.schema.json` are generated from the Zod schemas in `packages/hatchmark/src/spec/` by `pnpm gen:schema` and committed; a test fails when they drift. Only schemas named with `.meta({ id: "Format" })` become `$defs` entries, under that name, and everything else is inlined. Name a schema when it is a real concept that several fields share or that editors and agents should recognise (a block, a filter, a period range), using a PascalCase name unique across the spec, and leave small one-off fields inline. The shipped names are listed in `test/spec/json-schema.test.ts`, so adding, renaming or removing one is an explicit change there. A recursive schema must be named: an unnamed one would get a generated `__schemaN` name, which a test rejects.

#### Docs site

The docs site is a [Mintlify](https://mintlify.com) project built from the docs the package bundles, `packages/hatchmark/docs/`, which `hatchmark docs` also prints. `pnpm docs:gen` runs `scripts/docs-site.ts`, which writes the site to `dist/docs-site/`: it lifts each page's heading into the title, adds the description from its page list, rewrites links to site routes and embeds the live component gallery on component pages. Navigation and theme live in `docs/docs.json`. Nothing generated is committed: on every push to main, `.github/workflows/docs-site.yml` rebuilds and validates the site and force-pushes it to the `docs-site` branch, which Mintlify deploys. CI builds the site on every pull request and runs `mint validate` and `mint broken-links --check-anchors` on it. To preview locally, run `pnpm docs:gen`, then `npx mint dev` in `dist/docs-site/`.

#### Component previews

Every pull request gets a deployed gallery of every component variant, light and dark, desktop and 390 px, on Cloudflare Workers. `preview-build` (`.github/workflows/preview.yml`) builds the static site without secrets and uploads it as an artifact. `preview-deploy` (`.github/workflows/preview-deploy.yml`, triggered by `workflow_run` and always run from main's copy) validates the artifact as data and deploys it. Each pull request gets a stable URL, `https://pr-<number>-hatchmark-preview.hatchmark.workers.dev`, posted as a comment that updates on every push and reported as a `preview-deploy` commit status; main deploys to `https://components.hatchmark.dev`, the address the docs embed. Every entry has its own link, such as `https://components.hatchmark.dev/#/map/us-tiles-narrow?theme=dark&width=mobile`. Components appear once the renderer registers them in [`packages/preview/src/entries.ts`](packages/preview/src/entries.ts); see [packages/preview/README.md](packages/preview/README.md) for the plug-in point and how deploys work.
