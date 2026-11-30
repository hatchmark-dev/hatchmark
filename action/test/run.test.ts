import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const RUN = fileURLToPath(new URL("../run.ts", import.meta.url));
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const FAKE_CLI = `import { writeFileSync } from "node:fs";
const [command, ...rest] = process.argv.slice(2);
const cwd = rest[rest.indexOf("--cwd") + 1];
const base = /[\\/]base$/.test(cwd);
const ok = { format_version: "1", ok: true, error_count: 0, warning_count: 0, diagnostics: [] };
if (command === "check") console.log(JSON.stringify(ok));
if (command === "build") {
  if (process.env.FAKE_NOISE) console.log("::error::injected");
  else console.log(JSON.stringify({ ...ok, pages: [{ dashboard: "sales", blocks: [{ id: "trend", type: "line", digest: base ? "a" : "b" }] }] }));
}
if (command === "render") {
  writeFileSync(rest[rest.indexOf("--out") + 1], "png");
  console.log(JSON.stringify(ok));
}
`;

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  return new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile(cmd, args, { cwd, env }, (error, stdout) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout });
    });
  });
}

interface Call {
  method: string;
  url: string;
}

async function stubApi(state: {
  headSha: string;
  comments: { id: number; body: string; user: { login: string } }[];
}) {
  const calls: Call[] = [];
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let s = "";
      req.on("data", (c) => {
        s += c;
      });
      req.on("end", () => resolve(s));
    });
  const server = createServer(async (req, res) => {
    const url = req.url ?? "";
    const method = req.method ?? "GET";
    calls.push({ method, url });
    const body = await read(req);
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url === "/user") return send(403, { message: "Resource not accessible by integration" });
    if (url.startsWith("/repos/acme/shop/pulls/"))
      return send(200, { number: 7, base: { sha: "x" }, head: { sha: state.headSha } });
    if (url.includes("/git/ref/heads/")) return send(404, {});
    if (url.endsWith("/git/blobs") || url.endsWith("/git/trees") || url.endsWith("/git/commits"))
      return send(201, { sha: "c".repeat(40) });
    if (url.endsWith("/git/refs")) return send(201, {});
    if (url.includes("/issues/7/comments?")) return send(200, state.comments);
    if (method === "POST" && url.endsWith("/issues/7/comments")) {
      state.comments.push({
        id: 100 + state.comments.length,
        body: JSON.parse(body).body,
        user: { login: "github-actions[bot]" },
      });
      return send(201, {});
    }
    if (method === "PATCH" && url.includes("/issues/comments/")) {
      const id = Number(url.split("/").at(-1));
      const comment = state.comments.find((c) => c.id === id);
      if (comment) comment.body = JSON.parse(body).body;
      return send(200, {});
    }
    if (method === "DELETE" && url.includes("/issues/comments/")) {
      const id = Number(url.split("/").at(-1));
      state.comments = state.comments.filter((c) => c.id !== id);
      return send(204, {});
    }
    send(404, {});
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { calls, url: `http://127.0.0.1:${port}` };
}

async function repo(): Promise<{ root: string; base: string; head: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-action-"));
  dirs.push(root);
  const git = (...args: string[]) =>
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], root);
  await git("init", "-q", "-b", "main");
  await writeFile(path.join(root, "hatchmark.yaml"), "version: 1\n");
  await git("add", "-A");
  await git("commit", "-qm", "base");
  const base = (await git("rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(root, "hatchmark.yaml"), "version: 1\nname: shop\n");
  await git("commit", "-qam", "head");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("remote", "add", "origin", root);
  await writeFile(path.join(root, "cli.ts"), FAKE_CLI);
  return { root, base, head };
}

async function action(
  r: { root: string; base: string; head: string },
  apiUrl: string,
  extra: { fork?: boolean; env?: Record<string, string> } = {},
) {
  const event = path.join(r.root, "..", `${path.basename(r.root)}-event.json`);
  dirs.push(event);
  await writeFile(
    event,
    JSON.stringify({
      pull_request: {
        number: 7,
        base: { sha: r.base },
        head: { sha: r.head, repo: { full_name: extra.fork ? "someone/shop" : "acme/shop" } },
      },
    }),
  );
  const temp = path.join(r.root, ".tmp");
  await mkdir(temp, { recursive: true });
  return sh(process.execPath, [RUN], r.root, {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GITHUB_WORKSPACE: r.root,
    GITHUB_EVENT_PATH: event,
    GITHUB_REPOSITORY: "acme/shop",
    GITHUB_API_URL: apiUrl,
    GITHUB_TOKEN: "token",
    HATCHMARK_CLI: path.join(r.root, "cli.ts"),
    RUNNER_TEMP: temp,
    ...extra.env,
  });
}

const marker = "<!-- hatchmark-action:. -->";

describe("action run", { timeout: 60_000 }, () => {
  it("finds its comment by the marker with any token, updates it and deletes duplicates", async () => {
    const r = await repo();
    const state = {
      headSha: r.head,
      comments: [
        { id: 1, body: "an unrelated comment", user: { login: "someone" } },
        {
          id: 2,
          body: `${marker}
old`,
          user: { login: "fixture-app[bot]" },
        },
        {
          id: 3,
          body: `${marker}
duplicate`,
          user: { login: "github-actions[bot]" },
        },
      ],
    };
    const api = await stubApi(state);
    const { code } = await action(r, api.url);
    expect(code).toBe(0);
    expect(state.comments.map((c) => c.id)).toEqual([1, 2]);
    expect(state.comments[0]?.body).toBe("an unrelated comment");
    expect(api.calls.some((c) => c.url === "/user")).toBe(false);
    expect(state.comments[1]?.body).toContain("**1 chart changed**");
    expect(state.comments[1]?.body).toContain(
      `/acme/shop/raw/${"c".repeat(40)}/pr-7/${r.head.slice(0, 12)}/_/after/sales.trend.png`,
    );
  });

  it("publishes nothing when a newer commit is on the pull request", async () => {
    const r = await repo();
    const state = { headSha: "f".repeat(40), comments: [] };
    const api = await stubApi(state);
    const { code } = await action(r, api.url);
    expect(code).toBe(0);
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("only reads for a pull request from a fork, and renders nothing", async () => {
    const r = await repo();
    const state = { headSha: r.head, comments: [] };
    const api = await stubApi(state);
    const { code, stdout } = await action(r, api.url, { fork: true });
    expect(code).toBe(0);
    expect(api.calls).toEqual([]);
    expect(stdout).toContain("comes from a fork");
  });

  it("never lets unstructured CLI output run workflow commands", async () => {
    const r = await repo();
    const api = await stubApi({ headSha: r.head, comments: [] });
    const { code, stdout } = await action(r, api.url, { env: { FAKE_NOISE: "1" } });
    expect(code).toBe(1);
    const lines = stdout.split("\n");
    const at = lines.indexOf("::error::injected");
    expect(lines[at - 1]).toMatch(/^::stop-commands::/);
  });

  it("refuses a project outside the checkout", async () => {
    const r = await repo();
    const api = await stubApi({ headSha: r.head, comments: [] });
    const { code, stdout } = await action(r, api.url, { env: { HATCHMARK_PROJECT: ".." } });
    expect(code).toBe(1);
    expect(stdout).toContain("outside the repository checkout");
  });
});
