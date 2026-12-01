import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../hatchmark/gallery/variants.js";
import { blockPayload } from "../../hatchmark/src/render/index.js";
import { buildPackage, SERVER_ONLY } from "../scripts/package.ts";

const PACKAGES = path.join(import.meta.dirname, "../..");
const manifest = async (name: string) =>
  JSON.parse(await readFile(path.join(PACKAGES, name, "package.json"), "utf8"));
const inputs: Record<string, string[]> = {};

beforeAll(async () => {
  inputs.elements = await buildPackage(
    path.join(PACKAGES, "elements"),
    { index: "src/index.ts", "server.browser": "src/server-browser.ts", server: "src/server.ts" },
    ["index", "server.browser"],
  );
  inputs.react = await buildPackage(
    path.join(PACKAGES, "react"),
    { index: "src/index.tsx", server: "src/server.ts" },
    ["index"],
  );
}, 180_000);

describe("the @hatchmark/elements and @hatchmark/react packages", () => {
  it("carry the engine's renderer and none of its CLI, data adapters, servers or DuckDB", () => {
    for (const name of ["elements", "react"]) {
      expect(inputs[name]?.filter((input) => SERVER_ONLY.test(input))).toEqual([]);
    }
    expect(inputs.elements).toContain("packages/hatchmark/src/render/block.ts");
  });

  it("are released with the engine, at its exact version", async () => {
    const engine = await manifest("hatchmark");
    const [elements, react] = [await manifest("elements"), await manifest("react")];
    expect([elements.version, react.version]).toEqual([engine.version, engine.version]);
    expect(react.dependencies["@hatchmark/elements"]).toBe("workspace:*");
    for (const pkg of [elements, react]) expect(pkg.private).toBeUndefined();
  });

  it("ship every file their published exports name", async () => {
    for (const name of ["elements", "react"]) {
      const { publishConfig, files } = await manifest(name);
      expect(files).toContain("dist");
      for (const target of Object.values(publishConfig.exports) as Record<string, string>[]) {
        for (const file of Object.values(target)) {
          await expect(access(path.join(PACKAGES, name, file))).resolves.toBeUndefined();
        }
      }
    }
  });

  it("draw a chart on the server from the built files, with no DOM", async () => {
    const data = GALLERY.map((e) => e.data).find((d) => d.blocks.some((b) => b.type === "kpi"));
    const block = data?.blocks.find((b) => b.type === "kpi");
    const payload = data && block && blockPayload(data, block.id, { palette: "bluebell" });
    if (!payload) throw new Error("no KPI in the gallery");
    const server = pathToFileURL(path.join(PACKAGES, "elements/dist/server.js")).href;
    const { renderChartHtml } = await import(server);
    const html: string = renderChartHtml(payload, { theme: "dark" });
    expect(html).toMatch(
      /^<hatchmark-chart [^>]*theme="dark"[^>]*><template shadowrootmode="open">/,
    );
    expect(html).toContain("hm-kpi-value");
  });
});
