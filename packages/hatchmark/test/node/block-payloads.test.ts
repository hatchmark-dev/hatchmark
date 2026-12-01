import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { MetricInfo } from "../../src/compiler/dashboard-data.js";
import { runDashboard } from "../../src/compiler/index.js";
import { usedGeographies } from "../../src/geo/index.js";
import { createDuckDbExecutor, nodeProjectHost } from "../../src/node/index.js";
import {
  blockPayload,
  cssPaint,
  gridItems,
  payloadDashboard,
  themeFor,
} from "../../src/render/index.js";
import { loadProject } from "../../src/spec/index.js";
import { blockValidator } from "../render/block-validator.js";

const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const NOW = new Date("2026-11-04T09:00:00Z");

const scrambled = (m: MetricInfo): MetricInfo => ({
  ...m,
  label: `Changed ${m.label}`,
  description: "Changed",
  format: { type: "percent", decimals: 3 },
  better: m.better === "down" ? "up" : "down",
});

const projects = existsSync(EXAMPLES)
  ? readdirSync(EXAMPLES, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(path.join(EXAMPLES, e.name, "hatchmark.yaml")))
      .map((e) => e.name)
  : [];

describe.runIf(projects.length > 0)("block payloads of the example projects", () => {
  it.each(projects)(
    "%s: every block's payload fits the schema and draws as the block draws alone from the whole dashboard",
    async (name) => {
      const root = path.join(EXAMPLES, name);
      const { project } = await loadProject(nodeProjectHost(root));
      const config = project?.config.spec;
      if (project === undefined || config === undefined) throw new Error(name);
      const look = { palette: config.palette ?? "bluebell" };
      const theme = themeFor("west-coast", look.palette);
      const validate = blockValidator();
      const executor = await createDuckDbExecutor({ root, config });
      try {
        let blocks = 0;
        for (const dashboard of project.dashboards.keys()) {
          const { data } = await runDashboard(project, dashboard, executor, NOW);
          if (data === undefined) throw new Error(`${name}/${dashboard}`);
          const geographies = usedGeographies(data.blocks);
          const { layoutGroups: _, ...whole } = data;
          for (const block of data.blocks) {
            const payload = blockPayload(data, block.id, look, { geographies });
            if (payload === undefined) throw new Error(block.id);
            expect(validate(payload) ? [] : validate.errors, `${dashboard}/${block.id}`).toEqual(
              [],
            );
            const draw = (shown: typeof data) =>
              gridItems(shown.blocks, { data: shown, theme, paint: cssPaint, geographies })[0]
                ?.html;
            expect(draw(payloadDashboard(payload)), `${dashboard}/${block.id}`).toBe(
              draw({ ...whole, blocks: [block] }),
            );
            const others = Object.fromEntries(
              Object.entries(data.metrics).map(([key, m]) => [
                key,
                Object.hasOwn(payload.metrics, key) ? m : scrambled(m),
              ]),
            );
            expect(
              draw({ ...whole, metrics: others, blocks: [block] }),
              `${dashboard}/${block.id}`,
            ).toBe(draw({ ...whole, blocks: [block] }));
            blocks++;
          }
        }
        expect(blocks).toBeGreaterThan(0);
      } finally {
        await executor.close();
      }
    },
    120_000,
  );
});
