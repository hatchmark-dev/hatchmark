# Theme

Every dashboard renders with the same theme: each block sits on a card, a surface a step off
the page with a 1px border and rounded corners, and all text is set in IBM Plex Sans. The theme
sets type, colour, spacing and chart styling, each in light and dark. Its tokens live in
[packages/render/src/themes/west-coast.json](../../../render/src/themes/west-coast.json), and the renderer reads
them through `packages/render/src/theme.ts`. A project gives its dashboards its own colours with `palette`
and its own mark with `brand.logo` ([Palettes](#palettes)) and its own browser icon with a
`favicon.svg` next to hatchmark.yaml ([Favicon](#favicon)). Light and dark follow the viewer's
system setting; `?theme=light` or `?theme=dark` on a page forces one.

The fonts ship with every build, covered by the SIL Open Font License
([assets/fonts/OFL.txt](../../assets/fonts/OFL.txt)).

## Type

`type` in the tokens file sets the size, line height and weight of each role in the page chrome:
`caption` (axis labels, legends, notes), `label` (buttons, column headings, tooltip headings), `body`
(table cells, tooltip rows), `title` (card titles) and `page` (the dashboard title). Every component
reads its text styles from these roles, so the theme changes them in one place. A role with
`phone` gets a separate size and line height on phone layouts.

## Series colours

Series take eight categorical slots, c1 to c8, in a fixed order, and wrap after the eighth. Each slot has two colours:

- **Stroke** (`data.<mode>.categorical`) paints lines, points, line legend keys and series-coloured text.
- **Fill** (`data.<mode>.categoricalFill`) paints bars, stacked and 100% segments, areas, pie and donut slices, and square legend keys.

Slot n is the same hue family in both sets, so a series keeps its colour when one card draws it as a line and another as bars. Every stroke and fill is at least 3:1 against the card in both modes, and the slots stay apart under deuteranopia, protanopia and tritanopia simulation; `checks.<mode>` in the tokens file records the measured numbers, and `test/render/tokens.test.ts` recomputes them.

## Series groups

A group of related series (see [components/groups.md](../components/groups.md)) takes one of three hue
families, in this order: blue (slots 1 and 5), pink and red (slots 2, 6 and 8), and green (slot 4).
Each family has three lightness steps as strokes and fills, in light and dark (`data.groups`), and
step 1 stays close to the family's base slot colour, moving only so that steps 2 and 3 always recede
(`checks.<mode>.groupCVD.leadVsBase` records how far). Slot 3 (cyan) and slot 7 (warm grey) host no group: cyan
cannot step in lightness without running into the blues, and grey steps would read as context.
While a group holds a family, ungrouped series skip its slots.

Every step is at least 3:1 against the card; every pair of steps in a family is at least ΔE2000 10
apart, and every step is at least 8 from the other families, from the ungrouped slots outside its
family and from the context grey, under normal vision and deuteranopia, protanopia and tritanopia
simulation. `checks.<mode>.groupContrastVsCard` and `checks.<mode>.groupCVD` record the measured
numbers, and `test/render/tokens.test.ts` recomputes them.

Categorical colours are adapted from the FT's g-chartcolour.

## Palettes

`palette` in hatchmark.yaml picks one of the curated palettes in the table below (`bluebell` unless set; `default` is another name for it). A palette sets the series strokes
and fills, the group families, the sequential map classes and the accent (the selected day in the
date picker, primary buttons and the header square). Type, radius, density, the good and bad
colours, greys, the diverging ramp and every other token stay the theme's.

```yaml
palette: fern
brand:
  logo: assets/meridian.svg
```

| Palette  | Lead, light / dark    | Slots 2 to 8                                       |
| -------- | --------------------- | -------------------------------------------------- |
| Bluebell | `#0f5499` / `#afd3fe` | pink, cyan, green, blue, claret, warm grey, red    |
| Iris     | `#4f3fd6` / `#dac9fe` | pink, cyan, green, blue, claret, warm grey, red    |
| Berry    | `#54003d` / `#ebafcd` | green, pink, cyan, navy blue, blue, warm grey, red |
| Fern     | `#124830` / `#80daac` | cyan, pink, navy blue, green, blue, warm grey, red |

Slot 1 holds the palette's lead colour, which is also the accent. Slots 2 to 8 are Bluebell
colours, and a slot keeps the same hue in light and dark, so a series keeps its colour when the
viewer switches modes. Each palette drops the Bluebell colour that sits closest to its lead and
reorders the rest only where that keeps the checks. Each palette retints one group family to the
lead's hue; that family takes slot 1 when a dashboard uses groups. The map classes run through the
lead's hue.

Every palette passes the same checks as Bluebell, recorded in `checks.<mode>` of
[packages/render/src/themes/palettes.json](../../../render/src/themes/palettes.json) and recomputed by
`test/render/tokens.test.ts`: series, group and map contrast and colour-vision separation, plus
checks on the lead and the ramp. The lead is at least ΔE2000 15 from every other slot (20 when the
two are within 30° of hue), and at least 8 from good, bad, context, no-data and text under every
simulation; as the accent it carries its text at 4.5:1 or better and stands 3:1 off the card. Every
slot is 3:1 or better on the page (light) and cardAlt (dark) as well as the card, and both the 7-step
sequential ramp and the rendered classes sampled from it change lightness monotonically, with
steps at least as far apart as Bluebell's. A palette cannot fail on a user's project, because each one is checked when it
is added, so there is no palette diagnostic.

`brand.logo` replaces the header square with an SVG file from the project, drawn 20 px tall and at
most 160 px wide. It is inlined into every page as an image, so scripts and external references in
it never run or load; it must be a well-formed SVG document of at most 64 KiB. The path must lead to a regular file
inside the project, after following links (`HM2060` otherwise); `HM2061` reports a file that is not
well-formed, has no `<svg>` root in the SVG namespace (`xmlns="http://www.w3.org/2000/svg"`) or is too large. Pick a logo that reads on both the light and the dark card.

## Favicon

Put icon files next to hatchmark.yaml and every page uses them as its browser tab icon; there is
nothing to set. `hatchmark build`, `hatchmark dev` and `hatchmark serve` pick up any of these
files:

| File                   | Used for                                                                          |
| ---------------------- | --------------------------------------------------------------------------------- |
| `favicon.svg`          | The tab icon in current browsers, sharp at every size.                            |
| `favicon.png`          | The tab icon in browsers that don't draw SVG icons. Square, 32 × 32 or larger.    |
| `favicon.ico`          | Older browsers and tools that read only ICO, usually holding 16 and 32 px images. |
| `apple-touch-icon.png` | The home screen icon on iPhone and iPad. 180 × 180 on an opaque background.       |

Any subset works. A `favicon.svg` covers most readers; add a `favicon.ico` for the rest and an
`apple-touch-icon.png` if readers pin the dashboards to a phone's home screen. An SVG icon can
switch colours with the browser's light and dark mode through a media query in its own styles:

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <style>
    path { fill: #171717 }
    @media (prefers-color-scheme: dark) { path { fill: #ededed } }
  </style>
  <path d="M4 4h24v24H4z"/>
</svg>
```

Build copies each file into `_hatchmark/` under a name that carries a hash of its content, so
readers get a changed icon on their next visit instead of the one their browser cached. `hatchmark
dev` reloads open pages when an icon file is added, changed or removed. Without any of these files
the pages link no icon and the browser shows its default. Images and PDFs from `hatchmark render`
have no browser tab, so they don't use the icons.

`hatchmark check` reports an icon file that can't be used as an error (`HM2066`): one larger
than 256 KiB, a link that leads outside the project, or a file that doesn't hold what its name says
(a well-formed SVG with an `<svg>` root in the SVG namespace, or a complete PNG or ICO image). An
icon is published as a file a reader can open on its own, so an SVG with a script, an event handler
attribute, an embedded document such as `<foreignObject>` or a `javascript:` link is refused too;
styles and media queries are fine. It warns (`HM2067`) about a file named like an icon that no page
links, such as `favicon.jpg` or `Favicon.svg`.

## Block heights

`blockHeight` in the tokens file sets what each `height` preset means, separately for desktop
(layouts 600 px and wider) and phone. `default` is the height every block had before presets.

| Token           | What it sets                                      | compact (desktop / phone) | default     | tall        |
| --------------- | ------------------------------------------------- | ------------------------- | ----------- | ----------- |
| `chart`         | Chart height in px; a key or more bars adds to it | 200 / 180                 | 280 / 230   | 400 / 320   |
| `pie`           | Largest pie or donut diameter in px               | 160 / 150                 | 240 / 240   | 360 / 280   |
| `kpiSize`       | KPI figure font size in px                        | 22 / 18                   | 28 / 20     | 36 / 24     |
| `kpiLineHeight` | KPI figure line height in px                      | 28 / 24                   | 32 / 28     | 44 / 32     |
| `sparkline`     | KPI sparkline height in px                        | 21 / 20                   | 24 / 24     | 33 / 28     |
| `tableRows`     | Body rows a table shows before it scrolls         | 7.5 / 7.5                 | 15.5 / 15.5 | 25.5 / 18.5 |
| `barRow`        | Shortest horizontal bar row in px                 | 22 / 22                   | 28 / 28     | 28 / 28     |
| `barRowMax`     | Tallest horizontal bar row in px                  | 30 / 30                   | 36 / 36     | 48 / 48     |

The values keep every chart legible at each preset: a compact plot still has three value ticks and
room for its key and tooltip, a pie's largest diameter follows the preset (on phones the card's width caps it first), and
a KPI sparkline keeps about three quarters of its figure's line height. A 22 px horizontal bar row
still fits its bar and a one-line name; names that wrap keep a two-line row at every preset. A tall table on a phone
stops at 18.5 rows so its scroll area never fills the screen.
