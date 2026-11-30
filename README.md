<p align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/hatchmark-lockup-stacked-dark.svg">
    <img alt="Hatchmark" src="assets/brand/hatchmark-lockup-stacked-light.svg" width="164" height="128">
  </picture>
  <br>
  <br>
</p>

Hatchmark is an open-core, agent-first dashboard renderer. An agent writes a short YAML spec; Hatchmark owns the look, the metric definitions, and the checks.

Status: early. Hatchmark is not on npm yet; [the quickstart](packages/hatchmark/docs/quickstart.md#install) builds it from this repository.

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to report bugs and request features.

## Repository layout

```
packages/
├─ hatchmark/   # the published package: spec, compiler, diagnostics, CLI
└─ preview/     # private: per-pull-request component preview gallery
site/           # private: the website's landing page
```

Hatchmark ships as one npm package, `hatchmark`, so a user installs one thing and the CLI, the schemas and the bundled docs always share one version. Modules inside it (`spec`, `diagnostics`, `compiler`, `cli`) keep their own directories. The repository is a pnpm workspace so that code which must stay separate later, such as the browser runtime or the agent benchmark, can live beside it as its own package.

## Development

Requires Node.js 22.18 or later on the 22 line, or 23.6 or later (the first releases that run TypeScript without flags), and pnpm (the version is pinned in `package.json`).

```sh
pnpm install
pnpm lint        # Biome: lint and format check
pnpm format      # apply formatting and safe lint fixes
pnpm typecheck
pnpm build
pnpm test        # Vitest
```

CI runs lint, typecheck with build, and tests on Node 22 and the current LTS for every pull request.

### JSON Schemas

`packages/hatchmark/schema/*.schema.json` are generated from the Zod schemas in `packages/hatchmark/src/spec/` by `pnpm gen:schema` and committed; a test fails when they drift. Only schemas named with `.meta({ id: "Format" })` become `$defs` entries, under that name, and everything else is inlined. Name a schema when it is a real concept that several fields share or that editors and agents should recognise (a block, a filter, a period range), using a PascalCase name unique across the spec, and leave small one-off fields inline. The shipped names are listed in `test/spec/json-schema.test.ts`, so adding, renaming or removing one is an explicit change there. A recursive schema must be named: an unnamed one would get a generated `__schemaN` name, which a test rejects.

### Docs site

The docs site is a [Mintlify](https://mintlify.com) project built from the docs the package bundles, `packages/hatchmark/docs/*.md`, which `hatchmark docs` also prints. `pnpm docs:gen` runs `scripts/docs-site.ts`, which writes the site to `dist/docs-site/`: it lifts each page's heading into the title, adds the description from its page list, rewrites links to site routes and embeds the live component gallery on component pages. Navigation and theme live in `docs/docs.json`. Nothing generated is committed: on every push to main, `.github/workflows/docs-site.yml` rebuilds and validates the site and force-pushes it to the `docs-site` branch, which Mintlify deploys. CI builds the site on every pull request and runs `mint validate` and `mint broken-links --check-anchors` on it. To preview locally, run `pnpm docs:gen`, then `npx mint dev` in `dist/docs-site/`.

### Component previews

Every pull request gets a deployed gallery of every component variant, light and dark, desktop and 390 px, on Cloudflare Workers. `preview-build` (`.github/workflows/preview.yml`) builds the static site without secrets and uploads it as an artifact. `preview-deploy` (`.github/workflows/preview-deploy.yml`, triggered by `workflow_run` and always run from main's copy) validates the artifact as data and deploys it. Each pull request gets a stable URL, `https://pr-<number>-hatchmark-preview.hatchmark.workers.dev`, posted as a comment that updates on every push and reported as a `preview-deploy` commit status; main deploys to `https://components.hatchmark.dev`, the address the docs embed. Every entry has its own link, such as `https://components.hatchmark.dev/#/map/us-tiles-narrow?theme=dark&width=mobile`. Components appear once the renderer registers them in [`packages/preview/src/entries.ts`](packages/preview/src/entries.ts); see [packages/preview/README.md](packages/preview/README.md) for the plug-in point and how deploys work.

### Website

`site/` is the Hatchmark website's landing page, built with Astro. Its hero, proof visuals and gallery cards are static HTML and inline SVG with illustrative figures, styled with the Default theme's tokens in light and dark. See [site/README.md](site/README.md).

## License

Hatchmark is licensed under the [Apache License 2.0](LICENSE).
