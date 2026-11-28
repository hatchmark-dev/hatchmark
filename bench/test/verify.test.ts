import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { BenchContext } from "../src/target.ts";
import { hatchmark } from "../src/targets/hatchmark.ts";
import { sha256File } from "../src/util.ts";
import { checkArtifact, saveArtifact } from "../src/verify.ts";

const root = mkdtempSync(join(tmpdir(), "bench-verify-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const write = (path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};

describe("build manifests", () => {
  it("refuse a Hatchmark export once its spec, built CLI or HTML no longer match", async () => {
    write("bench/dashboards/hatchmark/hatchmark.yaml", "spec: 1\n");
    write("packages/hatchmark/dist/cli/bin.js", "export {};\n");
    write("work/hatchmark/data/orders.csv", "order_id\n1\n");
    write("work/hatchmark/dist/bench/index.html", "<p>old</p>\n");
    const ctx: BenchContext = {
      root,
      work: join(root, "work"),
      dataFile: join(root, "work/hatchmark/data/orders.csv"),
      dataset: {
        rows: 1,
        sha256: await sha256File(join(root, "work/hatchmark/data/orders.csv")),
        amountTotal: 0,
      },
      log: () => {},
    };
    saveArtifact(ctx, "hatchmark", await hatchmark.artifact(ctx));
    await hatchmark.verify(ctx);
    checkArtifact(ctx, "hatchmark", await hatchmark.artifact(ctx));

    for (const [path, changed] of [
      ["bench/dashboards/hatchmark/hatchmark.yaml", "spec: 2\n"],
      ["packages/hatchmark/dist/cli/bin.js", "export const v = 2;\n"],
      ["work/hatchmark/dist/bench/index.html", "<p>new</p>\n"],
    ] as const) {
      saveArtifact(ctx, "hatchmark", await hatchmark.artifact(ctx));
      write(path, changed);
      const current = await hatchmark.artifact(ctx);
      expect(() => checkArtifact(ctx, "hatchmark", current), path).toThrow(/other inputs/);
    }
  });
});
