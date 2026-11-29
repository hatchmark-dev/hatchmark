import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { DEFAULT_ROWS, writeOrders } from "./dataset.ts";
import { computeHeavyOracle } from "./heavy.ts";
import { defaultThreshold, host, sampleLoad, waitForLowLoad } from "./machine.ts";
import { measureOnce, type RunResult } from "./measure.ts";
import { computeOracle } from "./oracle.ts";
import { PROFILES } from "./profiles.ts";
import { type BuildSample, type Conditions, type Results, renderReport } from "./report.ts";
import { collectRuns, mismatch } from "./runs.ts";
import type { BenchContext, Dataset, Target } from "./target.ts";
import { evidence, evidenceHeavy } from "./targets/evidence.ts";
import { hatchmark, hatchmarkHeavy } from "./targets/hatchmark.ts";
import { metabase, metabaseHeavy } from "./targets/metabase.ts";
import { superset, supersetHeavy } from "./targets/superset.ts";
import { run, sha256File } from "./util.ts";
import { checkArtifact, saveArtifact } from "./verify.ts";

const TARGETS: Record<string, Target> = {
  hatchmark,
  evidence,
  metabase,
  superset,
  "hatchmark-heavy": hatchmarkHeavy,
  "evidence-heavy": evidenceHeavy,
  "metabase-heavy": metabaseHeavy,
  "superset-heavy": supersetHeavy,
};
const USAGE = `Usage: node bench/src/cli.ts <command> [targets...] [options]

Commands:
  dataset                 write the orders dataset (--rows, default ${DEFAULT_ROWS})
  setup <targets>         install, provision and build each target's dashboard
  build-time <targets>    time each target's build from raw data (--runs, --warmup)
  measure <targets>       load the dashboard and apply the region filter (--runs, --warmup, --profile)
  teardown <targets>      remove the containers a target started (and Postgres with the last server)
  report                  print the results file as Markdown

Targets: ${Object.keys(TARGETS).join(", ")}

Options:
  --work <dir>         scratch directory (default bench/.work)
  --out <file>         results file (default <work>/results.json); one file holds one set of conditions
  --rows <n>           dataset rows
  --runs <n>           quiet runs to collect per target (default 7; build-time default 5)
  --warmup <n>         discarded runs first (default 1)
  --profile <name>     ${Object.keys(PROFILES).join(" or ")} (default phone)
  --threshold <load>   1-minute load average above which a run waits, and is excluded if it still runs
                       above it (default a quarter of the logical cores: ${defaultThreshold()})
  --max-wait <s>       longest wait for the load to drop before trying a run anyway (default 600)
  --max-attempts <n>   most runs per target after the warm-ups, excluded ones included (default 4 x --runs)
  --screenshots        save every run's dashboard before and after the filter, and at a failure, in <work>/screens`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    work: { type: "string" },
    out: { type: "string" },
    rows: { type: "string" },
    runs: { type: "string" },
    warmup: { type: "string", default: "1" },
    profile: { type: "string", default: "phone" },
    threshold: { type: "string" },
    "max-wait": { type: "string", default: "600" },
    "max-attempts": { type: "string" },
    screenshots: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});

const [command, ...names] = positionals;
if (!command || values.help) {
  console.log(USAGE);
  process.exit(command ? 0 : 2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const work = resolve(values.work ?? join(root, "bench/.work"));
const out = resolve(values.out ?? join(work, "results.json"));
const dataFile = join(work, "data/orders.csv");
const metaFile = join(work, "data/meta.json");
const threshold = values.threshold ? Number(values.threshold) : defaultThreshold();
const maxWait = Number(values["max-wait"]) * 1000;
const warmups = Number(values.warmup);
const log = (line: string) => console.error(`[${new Date().toISOString()}] ${line}`);
mkdirSync(work, { recursive: true });

function fail(message: string, code = 2): never {
  console.error(message);
  process.exit(code);
}

const targets = names.map((name) => TARGETS[name] ?? fail(`unknown target "${name}"\n\n${USAGE}`));

async function dataset(): Promise<Dataset> {
  if (!existsSync(dataFile) || !existsSync(metaFile))
    fail("no dataset yet: run the dataset command first", 3);
  const meta: Dataset = JSON.parse(readFileSync(metaFile, "utf8"));
  if ((await sha256File(dataFile)) !== meta.sha256) {
    fail(`${dataFile} no longer matches data/meta.json; run the dataset command again`, 3);
  }
  return meta;
}

function conditionsFor(data: Dataset): Conditions {
  const machine = host(threshold);
  return {
    head: run("git", ["rev-parse", "HEAD"], { cwd: root }).trim(),
    dirty:
      run("git", ["status", "--porcelain", "--", "bench", "packages"], { cwd: root }).trim() !== "",
    dataset: data,
    cpuModel: machine.cpuModel,
    logicalCores: machine.logicalCores,
    memoryGiB: machine.memoryGiB,
    loadThreshold: threshold,
  };
}

function loadResults(conditions: Conditions): Results {
  if (!existsSync(out)) return { conditions, targets: {} };
  const results: Results = JSON.parse(readFileSync(out, "utf8"));
  const difference = mismatch(results.conditions, conditions);
  if (difference) {
    fail(
      `${out} was recorded under other conditions (commit, dataset, host or load threshold); use --out with a new file.\n${difference}`,
    );
  }
  return results;
}

async function certify(ctx: BenchContext, target: Target, results?: Results) {
  await target.verify(ctx);
  const artifact = await target.artifact(ctx);
  checkArtifact(ctx, target.manifest ?? target.name, artifact);
  const difference = mismatch(results?.targets[target.name]?.artifact, artifact);
  if (difference) {
    fail(
      `${out} holds ${target.name} results from another build of its spec, CLI or output; use --out with a new file.\n${difference}`,
    );
  }
  return artifact;
}

function saveResults(results: Results) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
}

if (command === "dataset") {
  const rows = Number(values.rows ?? DEFAULT_ROWS);
  const written = writeOrders(dataFile, rows);
  const oracle = await computeOracle(dataFile);
  const meta: Dataset = {
    rows: written,
    sha256: await sha256File(dataFile),
    amountTotal: oracle.amountTotal,
  };
  writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  log(`wrote ${written} rows to ${dataFile} (sha256 ${meta.sha256})`);
} else if (command === "setup") {
  const ctx: BenchContext = { root, work, dataFile, dataset: await dataset(), log };
  for (const target of targets) {
    log(`setup ${target.name}`);
    await target.setup(ctx);
    saveArtifact(ctx, target.manifest ?? target.name, await target.artifact(ctx));
    await certify(ctx, target);
    log(`${target.name} ready: ${target.version(ctx)}`);
  }
} else if (command === "build-time") {
  const data = await dataset();
  const ctx: BenchContext = { root, work, dataFile, dataset: data, log };
  const wanted = Number(values.runs ?? 5);
  const results = loadResults(conditionsFor(data));
  for (const target of targets) {
    const build = target.build?.bind(target);
    if (!build) {
      log(`${target.name} has no build step; skipping`);
      continue;
    }
    await certify(ctx, target);
    const samples = await collectRuns<BuildSample>({
      wanted,
      warmups,
      maxAttempts: Number(values["max-attempts"] ?? wanted * 4),
      counts: (sample) => !sample.underLoad,
      attempt: async (run, warmup) => {
        const loadBefore = await waitForLowLoad(threshold, maxWait, log);
        const ms = await build(ctx);
        const loadAfter = sampleLoad();
        const underLoad = loadBefore.load1 > threshold || loadAfter.load1 > threshold;
        log(
          `${target.name} build ${warmup ? "warm-up" : `run ${run - warmups + 1}`}: ${Math.round(ms)} ms (load ${loadBefore.load1.toFixed(2)}–${loadAfter.load1.toFixed(2)})${underLoad ? " UNDER LOAD, excluded" : ""}`,
        );
        return { run, warmup, ms, loadBefore, loadAfter, underLoad };
      },
    });
    saveArtifact(ctx, target.manifest ?? target.name, await target.artifact(ctx));
    const artifact = await certify(ctx, target, results);
    const entry = results.targets[target.name] ?? { version: target.version(ctx) };
    entry.version = target.version(ctx);
    entry.artifact = artifact;
    entry.buildWanted = wanted;
    entry.build = samples;
    results.targets[target.name] = entry;
    saveResults(results);
  }
} else if (command === "measure") {
  const data = await dataset();
  const ctx: BenchContext = { root, work, dataFile, dataset: data, log };
  const profile =
    PROFILES[values.profile ?? "phone"] ?? fail(`unknown profile "${values.profile}"`);
  const wanted = Number(values.runs ?? 7);
  const oracle = {
    ...(await computeOracle(dataFile)),
    ...(targets.some((t) => t.expectations) ? { heavy: await computeHeavyOracle(dataFile) } : {}),
  };
  const results = loadResults(conditionsFor(data));
  const browser = await chromium.launch({ args: ["--disable-extensions"] });
  const measureConditions = {
    profile,
    browser: `Chromium ${browser.version()} (Playwright, headless)`,
  };
  const difference = mismatch(results.measure, measureConditions);
  if (difference) {
    await browser.close();
    fail(
      `${out} holds measurements with another profile or browser; use --out with a new file.\n${difference}`,
    );
  }
  results.measure = measureConditions;
  try {
    for (const target of targets) {
      const artifact = await certify(ctx, target, results);
      const session = await target.start(ctx);
      const queries: number[] = [];
      let samples: RunResult[];
      try {
        samples = await collectRuns<RunResult>({
          wanted,
          warmups,
          maxAttempts: Number(values["max-attempts"] ?? wanted * 4),
          counts: (sample) => !sample.underLoad && !sample.error,
          attempt: async (run, warmup) => {
            await waitForLowLoad(threshold, maxWait, log);
            const result = await measureOnce(browser, target, session, run, warmup, {
              profile,
              threshold,
              timeoutMs: 180_000,
              quietMs: 2000,
              quietCapMs: 120_000,
              oracle,
              ...(values.screenshots ? { screenshots: join(work, "screens") } : {}),
            });
            const label = warmup ? "warm-up" : `run ${run - warmups + 1}`;
            if (result.error) {
              log(`${target.name} ${label} failed: ${result.error.split("\n")[0]}`);
            } else {
              log(
                `${target.name} ${label}: first chart ${Math.round(result.firstChartMs ?? -1)} ms, all ${Math.round(result.allVisualsMs ?? -1)} ms, apply ${Math.round(result.applyToSettledMs ?? -1)} ms, JS ${result.totalBytes?.jsGzip} B gz, load ${result.loadBefore.load1.toFixed(2)}–${result.loadAfter.load1.toFixed(2)}${result.underLoad ? " UNDER LOAD, excluded" : ""}`,
              );
            }
            if (session.serverQueries && !warmup && !result.underLoad && !result.error) {
              queries.push(await session.serverQueries());
            }
            return result;
          },
        });
      } finally {
        await session.close();
      }
      const entry = results.targets[target.name] ?? { version: target.version(ctx) };
      entry.artifact = artifact;
      entry.version = target.version(ctx);
      entry.wanted = wanted;
      entry.runs = samples;
      if (queries.length > 0) entry.serverQueries = queries;
      results.targets[target.name] = entry;
      saveResults(results);
    }
  } finally {
    await browser.close();
  }
} else if (command === "teardown") {
  const ctx: BenchContext = {
    root,
    work,
    dataFile,
    dataset: { rows: 0, sha256: "", amountTotal: 0 },
    log,
  };
  for (const target of targets) await target.teardown?.(ctx);
} else if (command === "report") {
  if (!existsSync(out)) fail(`no results at ${out}`, 3);
  console.log(renderReport(JSON.parse(readFileSync(out, "utf8"))));
} else {
  fail(`unknown command "${command}"\n\n${USAGE}`);
}
