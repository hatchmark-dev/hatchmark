import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Results, type RunRecord, report } from "./agent/results.ts";
import { analyseSteps, claudeCodeTranscript, parseSteps, type Step } from "./agent/steps.ts";
import { findTask, TASKS } from "./agent/tasks.ts";
import { SETUP_ROWS, setupCsv, spawnRunner } from "./agent-setup.ts";

const USAGE = `Usage: node bench/src/agent-cli.ts <command> [options]

Commands:
  tasks                     list the tasks and their prompts as JSON
  prepare <task> <dir>      write the task's starting files into a new or empty directory and print the prompt
  grade <task> <dir>        grade the directory, analyse the transcript and append the run to --out
  report <results.json>     print the results as Markdown

Options:
  --cli <bin.js>            Hatchmark CLI the agent runs and the grader uses (default this checkout's)
  --rows <n>                rows of orders.csv, the same for prepare and grade (default ${SETUP_ROWS})
  --claude-code <file>      Claude Code stream-json transcript; gives steps, output tokens, cost and
                            duration
  --steps <file>            steps as JSON lines (see README) from any other agent
                            When prepare's CLI log next to the directory has entries, it is the
                            source of every hatchmark command, and the transcript adds reads, edits,
                            fetches and messages
  --forbid <regex>          also count a run as contaminated when a step's path, command or URL
                            matches; repeat for several
  --agent <name>            agent that ran, such as "Claude Code 2.1"
  --model <id>              model the agent ran
  --run <n>                 run number within the task
  --output-tokens <n>       output tokens, when the transcript does not give them
  --cost <usd>              cost in US dollars, when known
  --wall-seconds <n>        wall time of the run in seconds; overrides the transcript's duration
  --release <version>       release the results are for (default the CLI's version)
  --out <file>              results file to append to (default bench/.work/agent-results.json)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    cli: { type: "string" },
    rows: { type: "string" },
    "claude-code": { type: "string" },
    steps: { type: "string" },
    forbid: { type: "string", multiple: true },
    agent: { type: "string" },
    model: { type: "string" },
    run: { type: "string" },
    "output-tokens": { type: "string" },
    cost: { type: "string" },
    "wall-seconds": { type: "string" },
    release: { type: "string" },
    out: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const fail = (message: string): never => {
  console.error(message);
  process.exit(2);
};

const bench = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = resolve(values.cli ?? join(bench, "../packages/hatchmark/dist/cli/bin.js"));
const runner = spawnRunner([process.execPath, cli]);
const rows = Number(values.rows ?? SETUP_ROWS);
const [command, first, second] = positionals;

const loggedCli = (dir: string) => `${dir}.cli/hatchmark.mjs`;
const cliLog = (dir: string) => `${dir}.cli/log.jsonl`;

function writeLoggedCli(dir: string) {
  mkdirSync(`${dir}.cli`, { recursive: true });
  writeFileSync(
    loggedCli(dir),
    `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const child = spawn(process.execPath, [${JSON.stringify(cli)}, ...args], { stdio: ["inherit", "pipe", "pipe"] });
let output = "";
for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  from.on("data", (chunk) => {
    to.write(chunk);
    if (output.length < 20000) output += chunk;
  });
}
child.on("close", (code) => {
  const step = { kind: "command", command: ["hatchmark", ...args].join(" "), exitCode: code, output, cwd: process.cwd() };
  appendFileSync(${JSON.stringify(cliLog(dir))}, JSON.stringify(step) + "\\n");
  process.exit(code ?? 1);
});
`,
  );
}

function contextFor(dir: string): string {
  return `Work in ${dir}. The Hatchmark CLI is installed: run it as \`node ${loggedCli(dir)}\` wherever the docs say \`hatchmark\`. Edit the project's files as you need. Learn Hatchmark only from that CLI and the docs it prints (\`hatchmark docs\`); don't read Hatchmark's source code or repository.`;
}

if (values.help || command === undefined) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}

if (command === "tasks") {
  console.log(
    JSON.stringify(
      TASKS.map((t) => ({ id: t.id, prompt: t.prompt, answer: t.answer })),
      null,
      2,
    ),
  );
} else if (command === "prepare") {
  if (first === undefined || second === undefined) fail(USAGE);
  const task = findTask(String(first));
  const dir = resolve(String(second));
  if (existsSync(dir) && readdirSync(dir).length > 0) fail(`${dir} is not empty`);
  if (task.id !== "setup" && existsSync(dir))
    fail(`${dir} must not exist: hatchmark init creates it`);
  mkdirSync(task.id === "setup" ? dir : dirname(dir), { recursive: true });
  await task.prepare(dir, runner, setupCsv(rows));
  writeLoggedCli(dir);
  console.log(
    JSON.stringify(
      {
        task: task.id,
        dir,
        prompt: `${contextFor(dir)}\n\n${task.prompt}`,
        answer: task.answer ?? null,
      },
      null,
      2,
    ),
  );
} else if (command === "grade") {
  if (first === undefined || second === undefined) fail(USAGE);
  const task = findTask(String(first));
  const dir = resolve(String(second));
  const transcript =
    values["claude-code"] !== undefined
      ? claudeCodeTranscript(readFileSync(values["claude-code"], "utf8"))
      : values.steps !== undefined
        ? { steps: parseSteps(readFileSync(values.steps, "utf8")), usage: null }
        : { steps: [], usage: null };
  const logged = existsSync(cliLog(dir)) ? parseSteps(readFileSync(cliLog(dir), "utf8")) : [];
  const steps: Step[] =
    logged.length === 0
      ? transcript.steps
      : [
          ...logged,
          ...transcript.steps.map(
            (s): Step => (s.kind === "command" ? { kind: "read", path: s.command } : s),
          ),
        ];
  const analysis = analyseSteps(
    steps,
    [
      { from: `node ${loggedCli(dir)}`, to: "hatchmark" },
      { from: `node ${cli}`, to: "hatchmark" },
      { from: cli, to: "hatchmark" },
      { from: dir, to: "<project>" },
      { from: dirname(dir), to: "<runs>" },
      { from: homedir(), to: "~" },
    ],
    (values.forbid ?? []).map((pattern) => new RegExp(pattern)),
  );
  const grade = await task.grade(dir, runner, setupCsv(rows));
  const optional = (value: string | undefined) => (value === undefined ? null : Number(value));
  const record: RunRecord = {
    task: task.id,
    agent: values.agent ?? fail("grade needs --agent"),
    model: values.model ?? fail("grade needs --model"),
    run: Number(values.run ?? 1),
    passed: grade.passed,
    failures: grade.failures,
    contamination: analysis.contamination,
    outputTokens:
      transcript.usage?.outputTokens ??
      optional(values["output-tokens"]) ??
      fail("grade needs --output-tokens"),
    costUsd: optional(values.cost) ?? transcript.usage?.costUsd ?? null,
    wallSeconds: optional(values["wall-seconds"]) ?? transcript.usage?.wallSeconds ?? null,
    checkRuns: analysis.checkRuns,
    firstCheckClean: analysis.firstCheckClean,
    lost: analysis.lost,
  };
  const out = resolve(values.out ?? join(bench, ".work/agent-results.json"));
  const version = String((await runner(["version"], dir)).json.version ?? "unknown");
  const results: Results = existsSync(out)
    ? JSON.parse(readFileSync(out, "utf8"))
    : { format: 1, release: values.release ?? version, cli: version, rows, runs: [] };
  if (results.rows !== rows || results.cli !== version) {
    fail(`${out} holds runs of CLI ${results.cli} on ${results.rows} rows; use a new --out`);
  }
  results.runs.push(record);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  console.log(JSON.stringify(record, null, 2));
  process.exit(record.passed ? 0 : 1);
} else if (command === "report") {
  if (first === undefined) fail(USAGE);
  console.log(report(JSON.parse(readFileSync(String(first), "utf8"))));
} else {
  fail(`unknown command "${command}"\n\n${USAGE}`);
}
