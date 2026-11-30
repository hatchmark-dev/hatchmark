import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  gradeSetup,
  SETUP_ANSWER,
  SETUP_PROMPT,
  SETUP_ROWS,
  setupCsv,
  sha256,
  spawnRunner,
  transcriptStats,
} from "./agent-setup.ts";

const USAGE = `Usage: node bench/src/agent-setup-cli.ts <command> <dir> [options]

Commands:
  prepare <dir>   write orders.csv into a new or empty directory and print the prompt and the answer
  grade <dir>     find the project under <dir>, run check and build, and print the grade as JSON

Options:
  --rows <n>             rows of orders.csv, the same for prepare and grade (default ${SETUP_ROWS})
  --transcript <file>    Claude Code stream-json transcript to count turns, check runs and the done block
  --hatchmark <bin.js>   CLI to grade with (default this checkout's packages/hatchmark/dist/cli/bin.js)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rows: { type: "string" },
    transcript: { type: "string" },
    hatchmark: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const [command, target] = positionals;
if (values.help || command === undefined || target === undefined) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}
const dir = resolve(target);
const csv = setupCsv(Number(values.rows ?? SETUP_ROWS));

if (command === "prepare") {
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    console.error(`${dir} is not empty`);
    process.exit(2);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "orders.csv"), csv);
  console.log(JSON.stringify({ dir, prompt: SETUP_PROMPT, answer: SETUP_ANSWER }, null, 2));
} else if (command === "grade") {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const bin = resolve(values.hatchmark ?? join(root, "packages/hatchmark/dist/cli/bin.js"));
  const grade = gradeSetup(dir, spawnRunner([process.execPath, bin]), sha256(csv));
  if (values.transcript !== undefined) {
    grade.transcript = transcriptStats(readFileSync(values.transcript, "utf8"));
  }
  console.log(JSON.stringify(grade, null, 2));
  process.exit(grade.passed ? 0 : 1);
} else {
  console.error(`unknown command "${command}"\n\n${USAGE}`);
  process.exit(2);
}
