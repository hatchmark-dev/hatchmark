import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";

const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));

const projects = existsSync(EXAMPLES)
  ? readdirSync(EXAMPLES, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => existsSync(path.join(EXAMPLES, name, "hatchmark.yaml")))
  : [];

const pageText: Record<string, { dashboard: string; texts: string[] }> = {
  "cedar-valley-health": {
    dashboard: "capacity",
    texts: [
      "Occupancy peaks at 94.8% at 3 pm",
      "The system is at 91.4%, not the 87.6% a plain average gives",
    ],
  },
  "juniper-co": {
    dashboard: "online_store",
    texts: [
      "Three in four product viewers never add to cart",
      "23.6% of Product viewers · 76% drop off here",
      "2.91% of Sessions overall",
    ],
  },
  "ridgeline-freight": {
    dashboard: "operations",
    texts: ["Denver shipment change against a typical Monday: −30%"],
  },
  "the-ledger": {
    dashboard: "job-market",
    texts: [
      "Unemployment has eased to 4.1% from 4.5% last November",
      "South Dakota has the lowest rate, 2.0%; DC the highest, 5.4%",
      "Education and health added 59% of net payroll gains in the year to October 2026",
    ],
  },
};

async function json(args: string[], cwd: string): Promise<{ code: number; report: unknown }> {
  let stdout = "";
  const code = await cli([...args, "--json", "--cwd", cwd], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    cwd,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, report: JSON.parse(stdout.trim().split("\n").pop() ?? "null") };
}

describe.runIf(projects.length > 0)("example projects", () => {
  it.each(projects)(
    "%s checks and builds with no diagnostics",
    async (name) => {
      const root = path.join(EXAMPLES, name);
      const check = await json(["check", "--strict"], root);
      expect(check.report).toMatchObject({ diagnostics: [] });
      expect(check.code).toBe(0);
      const out = await mkdtemp(path.join(tmpdir(), `hatchmark-example-${name}-`));
      try {
        const build = await json(["build", "--no-cache", "--out", out], root);
        expect(build.report).toMatchObject({ ok: true, diagnostics: [] });
        expect(build.code).toBe(0);
        const page = pageText[name];
        if (page) {
          const html = await readFile(path.join(out, page.dashboard, "index.html"), "utf8");
          for (const text of page.texts) expect(html).toContain(text);
        }
      } finally {
        await rm(out, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
