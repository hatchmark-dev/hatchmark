# Docs page model

The pages live in `packages/hatchmark/docs/`. The same files ship in the package, so
`hatchmark docs` prints them for the installed version, and `scripts/docs-site.ts` builds the site at
https://hatchmark.dev/docs from them. `docs/docs.json` sets the navigation.

Every page is one of four kinds. Write it in that kind's shape, in that kind's folder:
`get-started/`, `guides/`, `components/` or `reference/` (`performance/` holds the benchmark). A
page's path without `.md` is its site route and its `hatchmark docs` topic.

## Get started

Quickstart, How Hatchmark works and agent setup. A reader goes from nothing to a built page.

- Commands first, one short sentence each. No options a first run doesn't need.
- End with next steps.

## Guides

One task, in numbered steps, such as "Build a dashboard".

- Title with the task. Open with what the reader will have at the end.
- Each step: one or two sentences, then the YAML or the command.
- Link to the reference for every field; don't list options.
- Up to about 1,200 words.

## Components

One page per block type, in this order:

1. `# Name` and one sentence.
2. The smallest useful example. The site puts the live preview under it.
3. `## Options`: a table of Field, Type, Default and Description, one line per row.
4. `## Examples`: a `###` heading per variant, one sentence and the YAML.
5. Feature sections such as `## Targets`.
6. `## Behavior`: what a reader notices, in up to six bullets.
7. `## Checks`: a table of the diagnostic codes the block raises.

`pnpm docs:gen` fails when a component page doesn't open with `## Options` and `## Examples` or
doesn't end with `## Checks`.

## Reference

Complete and exact: every field, value and default. This is what agents and `hatchmark docs
--search` rely on.

- A `##` heading per part of the file, and a `###` heading per field that needs more than one line,
  with **Type** and **Default** bullets first.
- Fields that fit on one line go in a table.
- Diagnostic codes go in the `## Checks` table at the end, not in the prose.

## Every page

- Say what a reader does or sees. Leave out what the code does to get there: locks, retries, pixel
  sizes, colours and timings belong in tests and the theme.
- One fact lives on one page; link to it from the others.
- Table cells are one line. A cell that needs more is a `###` section.
- Keep the topic names and the headings that other files link to. The agent skill links sections
  such as `dashboards#filters`, and the site checks every anchor.
