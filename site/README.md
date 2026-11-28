# @hatchmark/site

The Hatchmark website: the landing page and the docs. Private workspace package, never published.

```sh
pnpm build                                  # the hatchmark package and the preview gallery it reads
pnpm --filter @hatchmark/site run site      # writes site/dist/
pnpm --filter @hatchmark/site run dev       # after one run of prepare-site
```

- `src/pages/index.astro` is the landing page. Colours, the font and radii come from the Default theme (`packages/hatchmark/src/render/themes/default.json`, through `src/tokens.ts`), in light and dark following the system setting.
- `showcase/` is a Hatchmark project for a fictional shipping platform, Parcelwise. `showcase/generate.ts` writes its data. `scripts/prepare.ts` builds the project into `public/showcase/pages/`, renders the gallery cards into `public/showcase/tiles/` and the component previews into `public/previews/`. All of `public/` except what is committed is generated.
- The docs are a Starlight content collection whose loader (`src/docs-loader.ts`) reads `packages/hatchmark/docs/`: the first heading becomes the page title, links between docs files become site links, and component pages get a Live previews section.
- `SITE_BASE` sets the base path. The pull request preview builds the site under `/website/` next to the component gallery.
