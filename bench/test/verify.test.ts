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
  it("refuse a Hatchmark export once its checkout or staged spec, built CLI or HTML no longer match", async () => {
    write("bench/dashboards/hatchmark/hatchmark.yaml", "spec: 1\n");
    write("work/hatchmark/hatchmark.yaml", "spec: 1\n");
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
    const certify = async () => {
      await hatchmark.verify(ctx);
      checkArtifact(ctx, "hatchmark", await hatchmark.artifact(ctx));
    };
    saveArtifact(ctx, "hatchmark", await hatchmark.artifact(ctx));
    await certify();

    for (const [path, changed] of [
      ["bench/dashboards/hatchmark/hatchmark.yaml", "spec: 2\n"],
      ["work/hatchmark/hatchmark.yaml", "spec: 3\n"],
      ["packages/hatchmark/dist/cli/bin.js", "export const v = 2;\n"],
      ["work/hatchmark/dist/bench/index.html", "<p>new</p>\n"],
    ] as const) {
      write("bench/dashboards/hatchmark/hatchmark.yaml", "spec: 1\n");
      write("work/hatchmark/hatchmark.yaml", "spec: 1\n");
      saveArtifact(ctx, "hatchmark", await hatchmark.artifact(ctx));
      await certify();
      write(path, changed);
      await expect(certify(), path).rejects.toThrow(/staged spec|other inputs/);
    }
  });
});
