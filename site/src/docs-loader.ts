import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import type { Loader } from "astro/loaders";
import { GITHUB, url } from "./links.ts";

const REPO = join(process.cwd(), "..");
export const DOCS = join(REPO, "packages", "hatchmark", "docs");
const PREVIEWS = join(REPO, "site", "public", "previews");

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : entry.name.endsWith(".md")
        ? [join(dir, entry.name)]
        : [],
  );

export const slugOf = (file: string): string => {
  const path = relative(DOCS, file).replace(/\\/g, "/").replace(/\.md$/, "");
  return path === "README" ? "docs" : `docs/${path.toLowerCase()}`;
};

function rewriteLinks(markdown: string, file: string): string {
  const from = posix.dirname(relative(DOCS, file).replace(/\\/g, "/"));
  return markdown.replace(/\]\(([^)\s#:]+\.md)(#[^)\s]*)?\)/g, (_, target: string, hash = "") => {
    const path = posix.normalize(posix.join(from, target));
    if (path.startsWith("../")) {
      const repoPath = posix.normalize(posix.join("packages/hatchmark/docs", path));
      return `](${GITHUB}/blob/main/${repoPath}${hash})`;
    }
    const slug = slugOf(join(DOCS, path));
    return `](${url(`${slug}/`)}${hash})`;
  });
}

function previewSection(slug: string): string {
  const component = slug.match(/^docs\/components\/([a-z_]+)$/)?.[1];
  if (component === undefined) return "";
  try {
    readFileSync(join(PREVIEWS, component, "index.html"));
  } catch {
    return "";
  }
  return `

## Live previews

Every variant, rendered by Hatchmark from sample data. The previews follow your light or dark setting.

<iframe class="hm-preview" src="${url(`previews/${component}/`)}" title="${component} previews" loading="lazy"></iframe>
`;
}

export function hatchmarkDocs(): Loader {
  return {
    name: "hatchmark-docs",
    async load({ store, parseData, renderMarkdown, generateDigest }) {
      store.clear();
      for (const file of files(DOCS)) {
        const source = readFileSync(file, "utf8");
        const heading = source.match(/^# (.+)$/m);
        if (heading?.[1] === undefined) throw new Error(`${file} has no level-1 heading`);
        const id = slugOf(file);
        const body =
          rewriteLinks(source.replace(heading[0], "").trimStart(), file) + previewSection(id);
        const data = await parseData({
          id,
          data: { title: heading[1].replace(/`/g, "") },
          filePath: file,
        });
        store.set({
          id,
          data,
          body,
          filePath: relative(join(REPO, "site"), file),
          digest: generateDigest(body),
          rendered: await renderMarkdown(body),
        });
      }
    },
  };
}
