import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchBrowser } from "../../src/cli/browser.js";
import { defaultDeps } from "../../src/cli/commands/build.js";
import {
  pdfPageCount,
  pinDates,
  printGeometry,
  render,
  within,
} from "../../src/cli/commands/render.js";
import type { CommandContext } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";
import { EXAMPLE, removeProjects, writeExample } from "../node/fixture.js";
import { fromYaml } from "../yaml.js";

let root: string;

beforeAll(async () => {
  const dashboard = async (name: string) =>
    fromYaml(await readFile(path.join(EXAMPLE, "dashboards", `${name}.yaml`), "utf8"));
  const explorer = await dashboard("explorer");
  const themed = structuredClone(explorer) as { filters: { id: string }[] };
  for (const filter of themed.filters) if (filter.id === "grain") filter.id = "theme";
  const regions = {
    title: "Regions",
    period: { asOf: "latest_data", range: "last_12_months", compare: "none" },
    filters: [
      {
        type: "select",
        id: "region",
        label: "Region",
        column: "region",
        options: ["Americas", "EMEA", "APAC"],
      },
    ],
    blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }],
  };
  root = await writeExample({}, { explorer, sales: await dashboard("sales"), themed, regions });
});

afterAll(removeProjects);

const noBrowser = { ok: false as const, installable: true, reason: "found nothing in this test" };

async function cli(args: string[], env: Record<string, string> = {}) {
  let stdout = "";
  const code = await run(["render", ...args, "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, out: JSON.parse(stdout) };
}

const ctx = (): CommandContext => ({
  io: {
    stdout: () => {},
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  },
  root,
  mode: "json",
  color: false,
  quiet: false,
});

function deps(installs = vi.fn(async () => {})) {
  const launches = vi.fn(async () => noBrowser);
  return {
    deps: { ...defaultDeps, launchBrowser: launches, installHeadlessShell: installs },
    launches,
    installs,
  };
}

const codeOf = (out: { diagnostics: { code: string }[] }) => out.diagnostics[0]?.code;

describe("hatchmark render arguments", { timeout: 30_000 }, () => {
  it("needs exactly one dashboard name", async () => {
    const missing = await cli([]);
    expect(missing.code).toBe(2);
    expect(codeOf(missing.out)).toBe("HM0003");
    const extra = await cli(["sales", "explorer"]);
    expect(extra.code).toBe(2);
    expect(codeOf(extra.out)).toBe("HM0002");
  });

  it("refuses a dashboard whose filter id is the reserved theme parameter", async () => {
    const { code, out } = await cli(["themed", "--theme", "dark", "--filter", "theme=day"]);
    expect(code).toBe(1);
    expect(out.diagnostics.map((d: { code: string }) => d.code)).toContain("HM2050");
  });

  it("names the dashboards when the name is unknown", async () => {
    const { code, out } = await cli(["sale"]);
    expect(code).toBe(2);
    expect(out.diagnostics[0]).toMatchObject({
      code: "HM0002",
      expected: ["explorer", "regions", "sales", "themed"],
      help: 'did you mean "sales"?',
    });
  });

  it.each([
    [["--width", "100"], "--width 100 is outside 320 to 3840"],
    [["--width", "4000"], "--width 4000 is outside 320 to 3840"],
    [["--width", "800.5"], "--width must be a whole number"],
    [["--width", "wide"], "--width must be a whole number"],
    [["--scale", "0.5"], "--scale 0.5 is outside 1 to 4"],
    [["--scale", "x"], "--scale must be a number"],
    [["--theme", "sepia"], 'unknown --theme "sepia"'],
    [["--filter", "period"], '--filter "period" is not <id>=<value>'],
    [["--filter", "=week"], '--filter "=week" is not <id>=<value>'],
    [["--filter", "grain=week", "--filter", "grain=day"], "--filter grain is given more than once"],
  ])("rejects %j before running queries", async (args, message) => {
    const { code, out } = await cli(["sales", ...args]);
    expect(code).toBe(2);
    expect(out.diagnostics[0]).toMatchObject({ code: "HM0002", message });
  });

  it("rejects filters the dashboard does not have, listing the ones it has", async () => {
    const unknown = await cli(["explorer", "--filter", "region=EMEA"]);
    expect(unknown.code).toBe(2);
    expect(unknown.out.diagnostics[0]).toMatchObject({
      code: "HM0002",
      expected: ["period", "grain"],
    });
    const none = await cli(["sales", "--filter", "grain=week"]);
    expect(none.out.diagnostics[0].message).toBe(
      'dashboard "sales" has no filters, so --filter grain has nothing to set',
    );
  });

  it("rejects filter values the page would ignore", async () => {
    const grain = await cli(["explorer", "--filter", "grain=year"]);
    expect(grain.out.diagnostics[0]).toMatchObject({
      code: "HM0002",
      expected: ["day", "week:sunday", "month"],
    });
    const preset = await cli(["explorer", "--filter", "period=last_90_days"]);
    expect(preset.out.diagnostics[0].expected).toContain("last_30_days");
    for (const range of [
      "2026-10-31..2026-10-01",
      "2026-02-30..2026-03-01",
      "2020-01-01..2020-01-31",
    ]) {
      const custom = await cli(["explorer", "--filter", `period=${range}`]);
      expect(custom.code).toBe(2);
      expect(custom.out.diagnostics[0].help).toMatch(/custom range <first>\.\.<last>/);
    }
  });

  it("rejects an unknown block, listing the blocks", async () => {
    const { code, out } = await cli(["sales", "--block", "revenue_trend"]);
    expect(code).toBe(2);
    expect(out.diagnostics[0].expected).toEqual([
      "revenue",
      "orders",
      "aov",
      "refund_rate",
      "revenue_by_region",
      "revenue_by_channel",
      "by_country",
    ]);
  });
});

describe("hatchmark render to a PDF, arguments", { timeout: 30_000 }, () => {
  it.each([
    [["--out", "x.pdf", "--block", "revenue"], "--block applies to PNG output, and x.pdf is a PDF"],
    [["--out", "x.pdf", "--width", "800"], "--width applies to PNG output, and x.pdf is a PDF"],
    [
      ["--out", "x.PDF", "--theme", "dark"],
      "--theme dark applies to PNG output, and x.PDF is a PDF",
    ],
    [["--out", "x.pdf", "--paper", "legal"], 'unknown --paper "legal"'],
    [["--out", "x.pdf", "--scale", "3"], "--scale applies to PNG output, and x.pdf is a PDF"],
    [
      ["--out", "x.pdf", "--page-pngs", "--scale", "1"],
      "--scale applies to PNG output, and x.pdf is a PDF",
    ],
    [["--paper", "a4"], "--paper applies to PDF output only"],
    [["--out", "x.png", "--landscape"], "--landscape applies to PDF output only"],
    [["--page-pngs"], "--page-pngs applies to PDF output only"],
  ])("rejects %j before running queries", async (args, message) => {
    const { code, out } = await cli(["sales", ...args]);
    expect(code).toBe(2);
    expect(out.diagnostics[0]).toMatchObject({ code: "HM0002", message });
  });

  it("accepts the light theme and a4 with a PDF, then needs a browser", async () => {
    const { deps: d } = deps();
    const result = await render(
      ctx(),
      ["sales"],
      {
        out: "x.pdf",
        theme: "light",
        paper: "a4",
        landscape: true,
        filters: [],
        installBrowser: false,
      },
      d,
    );
    expect(result.exitCode).toBe(3);
  });
});

describe("print geometry", () => {
  it("prints the 720 px layout on Letter at full size inside half-inch margins", () => {
    const g = printGeometry({ width: 816, height: 1056 }, false);
    expect(g).toMatchObject({ scale: 1, viewport: 768, edge: 48 });
    expect(g.margin).toMatchObject({ left: "24px", right: "24px", top: "48px", bottom: "72px" });
    expect(g.pageHeight).toBe(936);
  });

  it("shrinks a layout wider than the paper and never enlarges one", () => {
    const a4 = printGeometry({ width: 793.701, height: 1122.52 }, false);
    expect(a4.scale).toBeCloseTo((793.701 - 96) / 720, 6);
    expect(a4.edge).toBeCloseTo(48, 6);
    const letter = printGeometry({ width: 816, height: 1056 }, true);
    expect(letter).toMatchObject({ viewport: 1024 });
    expect(letter.scale).toBeCloseTo(960 / 976, 6);
    const wide = printGeometry({ width: 793.701, height: 1122.52 }, true);
    expect(wide.scale).toBe(1);
    expect(wide.edge).toBeGreaterThan(48);
  });
});

describe("PDF bytes", () => {
  const pdf = (body: string) => new Uint8Array(Buffer.from(body, "latin1"));
  const sample =
    "1 0 obj\n<</Type /Pages\n/Count 2\n/Kids [2 0 R 3 0 R]>>\nendobj\n2 0 obj\n<</Type /Page>>\nendobj\n3 0 obj\n<</Type /Page>>\nendobj\n4 0 obj\n<</Creator (Chromium)\n/CreationDate (D:20261130041848+00'00')\n/ModDate (D:20261130041848+00'00')>>\nendobj\n";

  it("pins the print time to the data's as-of date without moving a byte", () => {
    const pinned = Buffer.from(pinDates(pdf(sample), "2026-10-31")).toString("latin1");
    expect(pinned).toHaveLength(sample.length);
    expect(pinned).toContain("/CreationDate (D:20261031000000+00'00')");
    expect(pinned).toContain("/ModDate (D:20261031000000+00'00')");
    expect(pinned).not.toContain("20261130");
  });

  it("leaves a date of another length alone rather than shift offsets", () => {
    const odd = sample.replace("D:20261130041848+00'00')\n/Mod", "D:20261130041848Z)\n/Mod");
    const pinned = Buffer.from(pinDates(pdf(odd), "2026-10-31")).toString("latin1");
    expect(pinned).toContain("/CreationDate (D:20261130041848Z)");
  });

  it("counts pages, not the page tree", () => {
    expect(pdfPageCount(pdf(sample))).toBe(2);
  });
});

describe("hatchmark render without a browser", { timeout: 30_000 }, () => {
  it("takes a select filter's value, and refuses one it does not offer", async () => {
    const wrong = await cli(["regions", "--filter", "region=Mars"]);
    expect(wrong.code).toBe(2);
    expect(wrong.out.diagnostics[0]).toMatchObject({
      code: "HM0002",
      expected: ["Americas", "EMEA", "APAC"],
    });
    const { deps: d } = deps();
    const result = await render(
      ctx(),
      ["regions"],
      { filters: ["region=EMEA"], installBrowser: false },
      d,
    );
    expect(result.exitCode).toBe(3);
  });

  it("exits 3 with HM0011 and offers --install-browser, downloading nothing", async () => {
    const { deps: d, installs } = deps();
    const result = await render(
      ctx(),
      ["explorer"],
      { filters: ["period=2026-10-01..2026-10-31", "grain=week:sunday"], installBrowser: false },
      d,
    );
    expect(result.exitCode).toBe(3);
    const diagnostic = (result.json as { diagnostics: { code: string; help: string }[] })
      .diagnostics[0];
    expect(diagnostic?.code).toBe("HM0011");
    expect(diagnostic?.help).toContain("--install-browser");
    expect(installs).not.toHaveBeenCalled();
  });

  it("downloads the headless shell once with --install-browser, then looks again", async () => {
    const { deps: d, launches, installs } = deps();
    const result = await render(ctx(), ["sales"], { filters: [], installBrowser: true }, d);
    expect(installs).toHaveBeenCalledTimes(1);
    expect(launches).toHaveBeenCalledTimes(2);
    expect(result.exitCode).toBe(3);
  });

  it("reports a failed download as HM0011", async () => {
    const failing = vi.fn(async () => {
      throw new Error("the Chromium headless shell download exited with code 1");
    });
    const { deps: d } = deps(failing);
    const result = await render(ctx(), ["sales"], { filters: [], installBrowser: true }, d);
    expect(result.exitCode).toBe(3);
    expect(JSON.stringify(result.json)).toContain("exited with code 1");
  });

  it("does not fall back when HATCHMARK_BROWSER names something that will not start", async () => {
    const result = await launchBrowser(
      { HATCHMARK_BROWSER: path.join(root, "no-such-browser") },
      path.join(root, "launch"),
      {},
    );
    expect(result).toMatchObject({ ok: false, installable: false });
    if (!result.ok) expect(result.reason).toContain("HATCHMARK_BROWSER is set to");
  });
});

describe("hatchmark render leaves no temporary files", { timeout: 60_000 }, () => {
  async function inEmptyTemp(work: () => Promise<unknown>): Promise<string[]> {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-render-test-"));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
      await work();
      return await readdir(dir);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("when HATCHMARK_BROWSER does not start", async () => {
    const left = await inEmptyTemp(async () => {
      const { code } = await cli(["sales"], {
        HATCHMARK_BROWSER: path.join(root, "no-such-browser"),
      });
      expect(code).toBe(3);
    });
    expect(left).toEqual([]);
  });

  it("after a render with the browser it finds, or none", async () => {
    const left = await inEmptyTemp(async () => {
      const { code } = await cli(["sales", "--block", "revenue", "--out", "found.png"]);
      expect([0, 3]).toContain(code);
    });
    expect(left).toEqual([]);
  });
});

describe("within", () => {
  it("gives up on work that never settles", async () => {
    await expect(within(new Promise(() => {}), 20)).rejects.toThrow(
      "the page did not finish drawing within 0.02 s",
    );
  });

  it("returns work that settles in time", async () => {
    await expect(within(Promise.resolve(7), 1000)).resolves.toBe(7);
  });
});
