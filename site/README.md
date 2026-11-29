# @hatchmark/site

The Hatchmark website: the landing page. Private workspace package, never published.

```sh
pnpm --filter @hatchmark/site run site      # writes site/dist/
pnpm --filter @hatchmark/site run dev
```

- `src/pages/index.astro` is the landing page. Colours, the font and radii come from the Default theme (`packages/hatchmark/src/render/themes/default.json`, through `src/tokens.ts`), in light and dark following the system setting.
- The landing art (the hero page, the proof visuals and the gallery cards) is static HTML and inline SVG in `src/landing/`, one file per artwork for desktop and one for mobile, styled with the theme's CSS variables so it follows light and dark. Its figures are illustrative. `src/components/Art.astro` shows the desktop or the mobile version.
- The Fast proof (`src/components/FastProof.astro`) shows measured benchmark medians. Its tool names and times are in one list at the top of the component; the method and every result are in the docs' benchmark page (`packages/hatchmark/docs/benchmark.md`).
- `DOCS_URL` in `src/links.ts` is where Docs and Get started point; it is a placeholder until the docs site is live.
- `SITE_BASE` sets the base path. The pull request preview builds the site under `/website/` next to the component gallery.
