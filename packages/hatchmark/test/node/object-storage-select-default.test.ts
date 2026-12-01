import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

const S3 = process.env.HM_TEST_S3_ENDPOINT;
const S3_KEY = process.env.HM_TEST_S3_KEY_ID ?? "";
const S3_SECRET = process.env.HM_TEST_S3_SECRET ?? "";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hm-select-default-"));
  roots.push(root);
  return root;
}

async function s3Put(bucket: string, key: string, body: string): Promise<void> {
  const file = path.join(await scratch(), "object");
  await writeFile(file, body);
  execFileSync("curl", [
    "-sf",
    "--aws-sigv4",
    "aws:amz:us-east-1:s3",
    "--user",
    `${S3_KEY}:${S3_SECRET}`,
    ...(key === "" ? ["-X", "PUT"] : ["-T", file]),
    `http://${S3}/${bucket}/${key}`,
  ]);
}

describe.skipIf(S3 === undefined)("a select default on a text column of an S3 source", () => {
  const bucket = `hm-${randomUUID().slice(0, 8)}`;
  const ZIPS = ["94103", "1.0", "1", "1e3", "1000", "SW1A 1AA"];

  for (const filter of ["default: 1.0", "options: ['1.0', '1'], default: 1.0"]) {
    it(`stops the build for ${filter}`, async () => {
      await s3Put(bucket, "", "").catch(() => undefined);
      await s3Put(
        bucket,
        "orders/a.csv",
        `day,zip,amount\n${ZIPS.map((z, i) => `2026-04-10,${JSON.stringify(z)},${2 ** i}`).join("\n")}\n`,
      );
      const root = await scratch();
      const files: Record<string, string> = {
        "hatchmark.yaml": toYaml({
          ...PROJECT_DEFAULTS,
          name: "Zips",
          timezone: "UTC",
          sources: {
            orders: {
              type: "csv",
              path: `s3://${bucket}/orders/*.csv`,
              storage: {
                key_id_env: "SHOP_KEY_ID",
                secret_env: "SHOP_SECRET",
                endpoint: S3,
                url_style: "path",
                use_ssl: false,
              },
            },
          },
        }),
        "metrics/revenue.yaml": toYaml({
          label: "Revenue",
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "amount",
          time: "day",
          format: { type: "number" },
          better: "up",
        }),
        "dashboards/d.yaml": `title: D\nperiod: { asOf: '2026-04-18', range: all_time, compare: none }\nfilters:\n  - { type: select, id: zip, column: zip, ${filter} }\nblocks:\n  - { type: kpi, id: revenue, metric: revenue }\n`,
      };
      for (const [name, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await writeFile(path.join(root, name), text);
      }
      let stdout = "";
      const code = await cli(["build", "--json", "--cwd", root], {
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => {},
        cwd: root,
        env: { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: S3_SECRET },
        stdoutIsTTY: false,
        isAgent: async () => false,
      });
      const report = JSON.parse(stdout.trim().split("\n").pop() ?? "null") as {
        diagnostics: { code: string; severity: string; pointer?: string }[];
      };
      expect(code).not.toBe(0);
      expect(
        report.diagnostics.filter((d) => d.severity === "error").map((d) => [d.code, d.pointer]),
      ).toEqual([["HM4098", "/filters/0/default"]]);
    }, 120_000);
  }
});
