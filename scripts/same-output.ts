import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUILT_AT = "2026-11-01T06:00:00.000Z";
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const base = args.find((arg) => !arg.startsWith("--")) ?? "origin/main";
const work = mkdtempSync(join(tmpdir(), "hatchmark-same-output-"));
const clock = join(work, "clock.mjs");
writeFileSync(
  clock,
  `const now = Date.parse(${JSON.stringify(BUILT_AT)});
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length === 0 ? [now] : args));
  }
  static now() {
    return now;
  }
};
`,
);

function run(cwd: string, command: string, commandArgs: string[], fixedClock = false): void {
  const env = { ...process.env };
  delete env.PREVIEW_PR;
  delete env.PREVIEW_SHA;
  if (fixedClock)
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(clock).href}`.trim();
  execFileSync(command, commandArgs, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
}

function site(tree: string, out: string): void {
  run(tree, "pnpm", ["build"]);
  run(tree, "pnpm", ["--filter", "@hatchmark/preview", "run", "site"], true);
  cpSync(join(tree, "packages", "preview", "dist", "site"), out, { recursive: true });
}

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

const tree = join(work, "base");
let failed = false;
let added = false;
try {
  run(ROOT, "git", ["worktree", "add", "--detach", tree, base]);
  added = true;
  run(tree, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]);
  const before = join(work, "before");
  const after = join(work, "after");
  site(tree, before);
  site(ROOT, after);
  const left = files(before);
  const right = files(after);
  const differences = [
    ...left.filter((file) => !right.includes(file)).map((file) => `only at ${base}: ${file}`),
    ...right.filter((file) => !left.includes(file)).map((file) => `only at the head: ${file}`),
    ...left
      .filter((file) => right.includes(file))
      .filter((file) => !readFileSync(join(before, file)).equals(readFileSync(join(after, file))))
      .map((file) => `differs: ${file}`),
  ];
  console.log(`compared ${right.length} files built at ${base} and at the head`);
  for (const line of differences.slice(0, 50)) console.log(line);
  if (differences.length > 50) console.log(`and ${differences.length - 50} more`);
  failed = differences.length > 0;
} finally {
  if (added) run(ROOT, "git", ["worktree", "remove", "--force", tree]);
  if (keep) console.log(`outputs kept in ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
