import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function cli(argv: string[], cwd: string) {
  let stdout = "";
  const code = await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, stdout, json: () => JSON.parse(stdout) };
}

async function sample(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-hint-"));
  dirs.push(dir);
  expect((await cli(["init", "shop"], dir)).code).toBe(0);
  return path.join(dir, "shop");
}

async function addBlocks(root: string, yaml: string) {
  const file = path.join(root, "dashboards/sales.yaml");
  await writeFile(file, `${await readFile(file, "utf8")}${yaml}`);
}

const map = (id: string, extra = "") =>
  `  - type: map\n    id: ${id}\n    geo: us-states\n    region: state\n    value: revenue\n    span: 12\n${extra}`;

interface Found {
  code: string;
  suggest?: string;
}

describe("hatchmark check suggests hatchmark suggest", () => {
  it("adds nothing when no diagnostic is about a missing feature", async () => {
    const root = await sample();
    const json = await cli(["check", "--json"], root);
    expect(json.json().diagnostics.some((d: Found) => "suggest" in d)).toBe(false);
    const human = await cli(["check", "--format", "human"], root);
    expect(human.stdout).not.toContain("Missing something?");
  });

  it("puts the command on the diagnostic and one line at the end of human output", async () => {
    const root = await sample();
    await addBlocks(root, map("revenue_map"));
    const json = await cli(["check", "--json"], root);
    expect(json.code).toBe(0);
    const diagnostics: Found[] = json.json().diagnostics;
    expect(diagnostics.filter((d) => d.code === "HM5040")).toEqual([
      expect.objectContaining({ suggest: "hatchmark suggest --component map --code HM5040" }),
    ]);
    expect(diagnostics.filter((d) => "suggest" in d)).toHaveLength(1);
    const human = await cli(["check", "--format", "human"], root);
    const lines = human.stdout.trimEnd().split("\n");
    expect(lines.slice(-2)).toEqual([
      "Missing something? Suggest it: hatchmark suggest --component map --code HM5040",
      "Add --title and --body to it; without --yes it prints a preview and sends nothing.",
    ]);
    expect(human.stdout.match(/Missing something\?/g)).toHaveLength(1);
  });

  it("repeats --code for several codes and names the block type once", async () => {
    const root = await sample();
    await addBlocks(
      root,
      `${map("first")}${map("second")}  - type: map\n    id: world\n    geo: world-countries\n    shape: tiles\n    region: state\n    value: avg_order_value\n    span: 12\n`,
    );
    const human = await cli(["check", "--format", "human"], root);
    expect(human.code).toBe(1);
    expect(human.stdout.trimEnd().split("\n").at(-2)).toBe(
      "Missing something? Suggest it: hatchmark suggest --component map --code HM2033 --code HM5040",
    );
    expect(human.stdout.match(/Missing something\?/g)).toHaveLength(1);
    const json = await cli(["check", "--json"], root);
    expect(
      json
        .json()
        .diagnostics.filter((d: Found) => "suggest" in d)
        .map((d: Found) => [d.code, d.suggest]),
    ).toEqual([
      ["HM5040", "hatchmark suggest --component map --code HM5040"],
      ["HM5040", "hatchmark suggest --component map --code HM5040"],
      ["HM2033", "hatchmark suggest --component map --code HM2033"],
    ]);
  });

  it("leaves out --component when the diagnostic is not about a block", async () => {
    const root = await sample();
    await copyFile(path.join(root, "data/orders.csv"), path.join(root, "data/orders[1].csv"));
    const config = path.join(root, "hatchmark.yaml");
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace("path: data/orders.csv", "path: data/orders[1].csv"),
    );
    const json = await cli(["check", "--json"], root);
    expect(json.json().diagnostics.filter((d: Found) => "suggest" in d)).toEqual([
      expect.objectContaining({ code: "HM2016", suggest: "hatchmark suggest --code HM2016" }),
    ]);
    const human = await cli(["check", "--format", "human"], root);
    expect(human.stdout.trimEnd().split("\n").at(-2)).toBe(
      "Missing something? Suggest it: hatchmark suggest --code HM2016",
    );
  });

  it("leaves out --component when the diagnostics name different components", async () => {
    const root = await sample();
    await copyFile(path.join(root, "data/orders.csv"), path.join(root, "data/orders[1].csv"));
    const config = path.join(root, "hatchmark.yaml");
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace("path: data/orders.csv", "path: data/orders[1].csv"),
    );
    await addBlocks(
      root,
      "  - type: map\n    id: world\n    geo: world-countries\n    shape: tiles\n    region: state\n    value: avg_order_value\n    span: 12\n",
    );
    const human = await cli(["check", "--format", "human"], root);
    expect(human.stdout.trimEnd().split("\n").at(-2)).toBe(
      "Missing something? Suggest it: hatchmark suggest --code HM2016 --code HM2033",
    );
    const json = await cli(["check", "--json"], root);
    expect(
      json
        .json()
        .diagnostics.filter((d: Found) => "suggest" in d)
        .map((d: Found) => [d.code, d.suggest])
        .sort(),
    ).toEqual([
      ["HM2016", "hatchmark suggest --code HM2016"],
      ["HM2033", "hatchmark suggest --component map --code HM2033"],
    ]);
  });

  it("gives agents a command that previews once --title and --body are added", async () => {
    const root = await sample();
    await addBlocks(root, map("revenue_map"));
    const json = await cli(["check", "--json"], root);
    const command: string = json.json().diagnostics.find((d: Found) => d.code === "HM5040").suggest;
    const argv = command.split(" ").slice(1);
    const missing = await cli([...argv, "--json"], root);
    expect(missing.code).toBe(2);
    const preview = await cli(
      [
        ...argv,
        "--title",
        "Bubble maps for totals",
        "--body",
        "Show totals by state as sized circles.",
        "--json",
      ],
      root,
    );
    expect(preview.code).toBe(0);
    expect(preview.json()).toMatchObject({
      sent: false,
      payload: { context: { component: "map", codes: ["HM5040"] } },
    });
  });

  it("ends the command line with a command a shell can parse, with guidance on its own line", async () => {
    const root = await sample();
    await addBlocks(root, map("revenue_map"));
    const output = async (opts: { terminal: boolean; env: Record<string, string> }) => {
      let stdout = "";
      await run(["check", "--format", "human", "--no-color"], {
        stdout: (t) => {
          stdout += t;
        },
        stderr: () => {},
        cwd: root,
        env: opts.env,
        stdoutIsTTY: opts.terminal,
        stdinIsTTY: opts.terminal,
        isAgent: async () => false,
      });
      return stdout.trimEnd().split("\n").slice(-2);
    };
    const quiet =
      "Add --title and --body to it; without --yes it prints a preview and sends nothing.";
    const asks = "It asks for a title and a description, and sends only after you confirm.";
    for (const [opts, guidance] of [
      [{ terminal: false, env: {} }, quiet],
      [{ terminal: true, env: { CI: "true" } }, quiet],
      [{ terminal: true, env: {} }, asks],
    ] as const) {
      const [line = "", next] = await output(opts);
      expect(next).toBe(guidance);
      expect(line.startsWith("Missing something? Suggest it: ")).toBe(true);
      const command = line.replace("Missing something? Suggest it: ", "");
      expect(command).toBe("hatchmark suggest --component map --code HM5040");
      expect(() => execFileSync("sh", ["-n", "-c", command])).not.toThrow();
    }
  });
});
