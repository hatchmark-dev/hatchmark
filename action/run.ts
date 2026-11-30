import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  annotations,
  type BuildReport,
  type ChartDiff,
  commentBody,
  diffCharts,
  MAX_RENDERS,
  marker,
  type Rendered,
  type Report,
} from "./report.ts";

const env = process.env;
const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
const cli = env.HATCHMARK_CLI ?? "";
const token = env.GITHUB_TOKEN ?? "";
const repo = env.GITHUB_REPOSITORY ?? "";
const api = env.GITHUB_API_URL ?? "https://api.github.com";
const server = env.GITHUB_SERVER_URL ?? "https://github.com";
const BRANCH = "hatchmark-renders";
const childEnv = Object.fromEntries(
  Object.entries(env).filter(([name]) => name !== "GITHUB_TOKEN" && name !== "INPUT_GITHUB-TOKEN"),
);

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

interface PullRequest {
  number: number;
  base: { sha: string };
  head: { sha: string; repo?: { full_name?: string } | null };
}

function exec(file: string, args: string[], cwd = workspace): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, env: childEnv, maxBuffer: 256 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

function printRaw(text: string): void {
  if (text.trim() === "") return;
  const stop = randomUUID();
  console.log(`::stop-commands::${stop}`);
  console.log(text);
  console.log(`::${stop}::`);
}

async function hatchmark<T>(args: string[], cwd: string): Promise<T | undefined> {
  const result = await exec(process.execPath, [cli, ...args, "--json", "--cwd", cwd]);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    printRaw(result.stdout + result.stderr);
    return undefined;
  }
}

function git(args: string[]): Promise<Run> {
  return exec("git", args);
}

async function github(method: string, route: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${api}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`);
  }
  return response.status === 204 ? undefined : response.json();
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function storeImages(files: { path: string; local: string }[]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const ref = (await github("GET", `/repos/${repo}/git/ref/heads/${BRANCH}`).catch(
      () => undefined,
    )) as { object: { sha: string } } | undefined;
    const parent = ref?.object.sha;
    const parentTree =
      parent === undefined
        ? undefined
        : (
            (await github("GET", `/repos/${repo}/git/commits/${parent}`)) as {
              tree: { sha: string };
            }
          ).tree.sha;
    const tree = [];
    for (const file of files) {
      const blob = (await github("POST", `/repos/${repo}/git/blobs`, {
        content: (await readFile(file.local)).toString("base64"),
        encoding: "base64",
      })) as { sha: string };
      tree.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    const created = (await github("POST", `/repos/${repo}/git/trees`, {
      tree,
      ...(parentTree ? { base_tree: parentTree } : {}),
    })) as { sha: string };
    const commit = (await github("POST", `/repos/${repo}/git/commits`, {
      message: "Store Hatchmark chart renders",
      tree: created.sha,
      parents: parent ? [parent] : [],
    })) as { sha: string };
    try {
      if (parent) {
        await github("PATCH", `/repos/${repo}/git/refs/heads/${BRANCH}`, { sha: commit.sha });
      } else {
        await github("POST", `/repos/${repo}/git/refs`, {
          ref: `refs/heads/${BRANCH}`,
          sha: commit.sha,
        });
      }
      return commit.sha;
    } catch (error) {
      if (attempt >= 3) throw error;
    }
  }
}

async function isLatest(pr: PullRequest): Promise<boolean> {
  const live = (await github("GET", `/repos/${repo}/pulls/${pr.number}`)) as PullRequest;
  return live.head.sha === pr.head.sha;
}

async function upsertComment(pr: PullRequest, body: string, dir: string): Promise<void> {
  const tag = marker(dir);
  const mine: number[] = [];
  for (let page = 1; page <= 30; page++) {
    const comments = (await github(
      "GET",
      `/repos/${repo}/issues/${pr.number}/comments?per_page=100&page=${page}`,
    )) as { id: number; body?: string }[];
    for (const c of comments) {
      if (c.body?.startsWith(tag)) mine.push(c.id);
    }
    if (comments.length < 100) break;
  }
  if (!(await isLatest(pr))) {
    console.log("A newer commit is on the pull request, so its run updates the comment instead.");
    return;
  }
  const [first, ...extra] = mine;
  if (first === undefined) {
    await github("POST", `/repos/${repo}/issues/${pr.number}/comments`, { body });
  } else {
    await github("PATCH", `/repos/${repo}/issues/comments/${first}`, { body });
  }
  for (const id of extra) {
    await github("DELETE", `/repos/${repo}/issues/comments/${id}`).catch(() => {});
  }
}

function segment(text: string): string {
  return encodeURIComponent(text);
}

async function main(): Promise<number> {
  const projectDir = path.resolve(workspace, env.HATCHMARK_PROJECT || ".");
  const realWorkspace = await realpath(workspace);
  const realProject = await realpath(projectDir).catch(() => projectDir);
  const inside = path.relative(realWorkspace, realProject);
  if (inside.startsWith("..") || path.isAbsolute(inside)) {
    console.log(`::error::The project directory ${projectDir} is outside the repository checkout.`);
    return 1;
  }
  const dir = inside.split(path.sep).join("/");

  const event = env.GITHUB_EVENT_PATH
    ? (JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8")) as { pull_request?: PullRequest })
    : {};
  const pr = event.pull_request;
  const fromFork = pr !== undefined && pr.head.repo?.full_name !== repo;
  const scratch = await mkdtemp(path.join(env.RUNNER_TEMP ?? tmpdir(), "hatchmark-"));

  let changed = new Set<string>();
  let baseFetched = false;
  if (pr) {
    baseFetched =
      (await git(["fetch", "--no-tags", "--depth=1", "origin", pr.base.sha])).code === 0;
    if (baseFetched) {
      const diff = await git(["diff", "--name-only", "-z", pr.base.sha]);
      changed = new Set(diff.stdout.split("\0").filter(Boolean));
    }
  }

  console.log("::group::hatchmark check");
  const check = await hatchmark<Report>(["check"], projectDir);
  console.log("::endgroup::");
  if (check === undefined) {
    console.log("::error::hatchmark check printed no report; see the log above.");
    return 1;
  }
  const seen = new Set(check.diagnostics.map((d) => JSON.stringify(d)));
  for (const line of annotations(check.diagnostics, dir, changed)) console.log(line);

  let build: BuildReport | undefined;
  if (check.ok) {
    console.log("::group::hatchmark build");
    build = await hatchmark<BuildReport>(["build"], projectDir);
    console.log("::endgroup::");
    if (build === undefined) {
      console.log("::error::hatchmark build printed no report; see the log above.");
      return 1;
    }
    const fresh = build.diagnostics.filter((d) => !seen.has(JSON.stringify(d)));
    for (const line of annotations(fresh, dir, changed)) console.log(line);
  }

  let diff: ChartDiff | undefined;
  let baseUnavailable: string | undefined;
  let worktree: string | undefined;
  const rendered: Rendered[] = [];
  const files: { path: string; local: string }[] = [];
  if (pr && build?.ok) {
    let baseBuild: BuildReport | undefined;
    const baseRoot = path.join(scratch, "base");
    const baseProject = path.join(baseRoot, dir);
    if (!baseFetched) baseUnavailable = "the base commit couldn't be fetched";
    else if ((await git(["worktree", "add", "--detach", baseRoot, pr.base.sha])).code !== 0) {
      baseUnavailable = "the base commit couldn't be checked out";
    } else {
      worktree = baseRoot;
      if (await exists(path.join(baseProject, "hatchmark.yaml"))) {
        console.log("::group::hatchmark build (base)");
        baseBuild = await hatchmark<BuildReport>(
          ["build", "--out", path.join(scratch, "base-dist")],
          baseProject,
        );
        console.log("::endgroup::");
        if (!baseBuild?.ok) {
          baseUnavailable = baseBuild
            ? `${plural(baseBuild.error_count, "error")} in its build`
            : "its build printed no report";
          baseBuild = undefined;
        }
      }
    }
    diff = diffCharts(baseBuild, build);
    const prefix = `pr-${pr.number}/${pr.head.sha.slice(0, 12)}/${dir || "_"}`;
    console.log("::group::hatchmark render");
    for (const chart of fromFork ? [] : diff.charts.slice(0, MAX_RENDERS)) {
      const name = `${segment(chart.dashboard)}.${segment(chart.block)}.png`;
      const entry: Rendered = { chart };
      for (const side of chart.status === "added" ? ["after"] : ["before", "after"]) {
        const local = path.join(scratch, side, name);
        await mkdir(path.dirname(local), { recursive: true });
        const result = await hatchmark<Report>(
          ["render", chart.dashboard, "--block", chart.block, "--out", local, "--install-browser"],
          side === "before" ? baseProject : projectDir,
        );
        if (!result?.ok) {
          entry.error = result?.diagnostics[0]?.message ?? "render printed no report";
          break;
        }
        const stored = `${prefix}/${side}/${name}`;
        files.push({ path: stored, local });
        entry[side as "before" | "after"] = stored;
      }
      rendered.push(entry);
    }
    console.log("::endgroup::");
  }
  if (worktree) await git(["worktree", "remove", "--force", worktree]);

  let imagesMissing: string | undefined;
  const latest = pr && !fromFork ? await isLatest(pr).catch(() => true) : true;
  if (!latest) {
    console.log("A newer commit is on the pull request, so its run publishes the charts instead.");
  } else if (files.length > 0) {
    try {
      const sha = await storeImages(files);
      const base = `${server}/${repo}/raw/${sha}/`;
      for (const r of rendered) {
        if (r.before) r.before = base + r.before.split("/").map(segment).join("/");
        if (r.after) r.after = base + r.after.split("/").map(segment).join("/");
      }
    } catch (error) {
      console.log(`::warning::Couldn't store the chart images: ${(error as Error).message}`);
      imagesMissing =
        "The images couldn't be stored on the `hatchmark-renders` branch, so this comment lists the charts only. Give the workflow `contents: write` permission to see them.";
    }
  }

  const body = commentBody({
    dir,
    check,
    build,
    diff,
    rendered,
    ...(baseUnavailable === undefined ? {} : { baseUnavailable }),
    ...(imagesMissing === undefined ? {} : { imagesMissing }),
    ...(pr ? { baseSha: pr.base.sha, headSha: pr.head.sha } : {}),
  });
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, body);
  if (pr && latest && !fromFork) {
    await upsertComment(pr, body, dir).catch((error: Error) => {
      console.log(`::warning::Couldn't comment on the pull request: ${error.message}`);
    });
  } else if (fromFork) {
    console.log(
      "This pull request comes from a fork, whose token can't comment; the results are in the job summary.",
    );
  }
  return check.ok && build?.ok ? 0 : 1;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

process.exitCode = await main();
