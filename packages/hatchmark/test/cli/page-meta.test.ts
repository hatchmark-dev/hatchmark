import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

const head = (html: string) => html.slice(0, html.indexOf("</head>"));
const metas = (html: string) =>
  head(html).match(/<meta (?:name|property)="(?:description|og:[a-z_]+|twitter:[a-z]+)"[^>]*>/g) ??
  [];

describe("the share tags in a built page's head", { timeout: 30_000 }, () => {
  it("describe the page with its title, project and description", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-page-meta-"));
    dirs.push(dir);
    expect(await run(["init", "shop", "--name", "Shop", "--cwd", dir], io)).toBe(0);
    const root = path.join(dir, "shop");
    await mkdir(path.join(root, "reports"), { recursive: true });
    await writeFile(
      path.join(root, "reports/monthly.md"),
      [
        "---",
        "title: Monthly <review>",
        "description: |",
        '  Revenue & "orders" so far,',
        "  by month.",
        "---",
        "",
        "```hatchmark",
        "type: kpi",
        "metric: revenue",
        "```",
        "",
      ].join("\n"),
    );
    expect(await run(["build", "--cwd", root, "--out", path.join(root, "out")], io)).toBe(0);
    const report = await readFile(path.join(root, "out/monthly/index.html"), "utf8");
    const project = head(report).match(/<title>Monthly &lt;review&gt; · ([^<]*)<\/title>/)?.[1];
    expect(project).toBeTruthy();
    const description = "Revenue &amp; &quot;orders&quot; so far, by month.";
    expect(metas(report)).toEqual([
      `<meta name="description" content="${description}">`,
      '<meta property="og:type" content="website">',
      `<meta property="og:site_name" content="${project}">`,
      '<meta property="og:title" content="Monthly &lt;review&gt;">',
      `<meta property="og:description" content="${description}">`,
      '<meta name="twitter:card" content="summary">',
    ]);
    const dashboard = await readFile(path.join(root, "out/sales/index.html"), "utf8");
    const title = dashboard.match(/<h1>([^<]*)<\/h1>/)?.[1];
    expect(metas(dashboard)).toContain(`<meta property="og:title" content="${title}">`);
  });
});
