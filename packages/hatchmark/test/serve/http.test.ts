import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHandler, PUBLIC_PREFIX, type ServeView } from "../../src/serve/http.js";
import { EXAMPLES, serveBuild } from "./built.js";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function site(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-serve-http-"));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return dir;
}

async function start(view: ServeView): Promise<string> {
  const handler = createHandler(view);
  const server = createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

function raw(base: string, pathname: string, method = "GET") {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = request(`${base}${pathname}`, { method }, (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    },
  );
}

const view = (current: string | undefined, assets = "/nonexistent"): ServeView => ({
  current: () => current,
  assets: () => assets,
  status: () => ({
    ready: current !== undefined,
    last_failure: { codes: ["HM2041"] },
  }),
  publicStatus: () => ({ format_version: "1", updated_at: null, stale_at: null, last_run: null }),
});

describe("the serve HTTP handler", () => {
  it("answers health, readiness and status before the first good build, and hides why from viewers", async () => {
    const base = await start(view(undefined));
    expect((await raw(base, "/healthz")).status).toBe(200);
    expect((await raw(base, "/readyz")).status).toBe(503);
    const status = await raw(base, "/status");
    expect(status.status).toBe(200);
    expect(status.body).toContain("HM2041");
    const page = await raw(base, "/sales/");
    expect(page.status).toBe(503);
    expect(page.headers["retry-after"]).toBe("30");
    expect(page.body).toContain("No build has finished successfully yet");
    expect(page.body).not.toContain("HM2041");
    expect(page.body).not.toContain("/status");
  });

  it("still serves hashed assets of earlier builds to pages sent before a swap", async () => {
    const dir = await site({ "sales/index.html": "x" });
    const pool = await site({ "hatchmark-periods.0123456789.js": "old()" });
    const base = await start(view(dir, pool));
    const old = await raw(base, "/_hatchmark/hatchmark-periods.0123456789.js");
    expect(old).toMatchObject({ status: 200, body: "old()" });
    expect(old.headers["cache-control"]).toContain("immutable");
    expect((await raw(base, "/hatchmark-periods.0123456789.js")).status).toBe(404);
    expect((await raw(base, "/_hatchmark/hatchmark-periods.js")).status).toBe(404);
  });

  it("serves the last good build with the right types and caching", async () => {
    const dir = await site({
      "index.html": "<h1>Dashboards</h1>",
      "sales/index.html": "<h1>Sales</h1>",
      "_hatchmark/hatchmark.0123456789.js": "run()",
      "_hatchmark/status.json": "{}",
    });
    const base = await start(view(dir));
    expect((await raw(base, "/readyz")).status).toBe(200);
    const page = await raw(base, "/sales/");
    expect(page).toMatchObject({ status: 200, body: "<h1>Sales</h1>" });
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.headers["cache-control"]).toBe("no-cache");
    const script = await raw(base, "/_hatchmark/hatchmark.0123456789.js");
    expect(script.headers["cache-control"]).toContain("immutable");
    expect((await raw(base, "/sales")).headers.location).toBe("/sales/");
    expect((await raw(base, "/")).body).toBe("<h1>Dashboards</h1>");
    const head = await raw(base, "/sales/", "HEAD");
    expect(head).toMatchObject({ status: 200, body: "" });
    expect((await raw(base, "/sales/", "POST")).status).toBe(405);
    expect((await raw(base, "/missing/")).status).toBe(404);
  });

  it("serves the live viewer status instead of the file the build wrote", async () => {
    const dir = await site({
      "sales/index.html": "x",
      "_hatchmark/status.json": '{"stale":"file"}',
    });
    const base = await start(view(dir));
    const status = await raw(base, "/_hatchmark/status.json");
    expect(JSON.parse(status.body)).toEqual({
      format_version: "1",
      updated_at: null,
      stale_at: null,
      last_run: null,
    });
    expect(status.headers["cache-control"]).toBe("no-store");
  });

  it("sends the root of a one-dashboard build to that dashboard", async () => {
    const dir = await site({ "sales/index.html": "x", "_hatchmark/a.css": "" });
    const base = await start(view(dir));
    const root = await raw(base, "/?theme=dark");
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe("/sales/?theme=dark");
  });

  it("never serves a file outside the build", async () => {
    const parent = await site({ "secret.txt": "token", "build/sales/index.html": "x" });
    const base = await start(view(path.join(parent, "build")));
    for (const attempt of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/sales/%2e%2e%2f%2e%2e%2fsecret.txt",
      "/%2e%2e%5csecret.txt",
      "/sales%00/",
      "/%E0%A4%A",
    ]) {
      const response = await raw(base, attempt);
      expect(response.status, attempt).toBeGreaterThanOrEqual(400);
      expect(response.body, attempt).not.toContain("token");
    }
  });

  it("never follows a symlink out of the build or into the API state", async () => {
    const parent = await site({
      "secret.txt": "token",
      "build/sales/index.html": "<h1>Sales</h1>",
      "build/_hatchmark/api/dashboards.json": '{"title":"api-state"}',
    });
    const dir = path.join(parent, "build");
    await symlink("_hatchmark/api", path.join(dir, "linkapi"));
    await symlink("_hatchmark", path.join(dir, "linkhm"));
    await symlink("..", path.join(dir, "up"));
    await symlink(path.join(parent, "secret.txt"), path.join(dir, "sales", "secret.txt"));
    await symlink("../_hatchmark/api/dashboards.json", path.join(dir, "sales", "state.json"));
    await symlink("sales", path.join(dir, "latest"));
    const base = await start(view(dir));
    for (const attempt of [
      "/linkapi/dashboards.json",
      "/linkhm/api/dashboards.json",
      "/up/secret.txt",
      "/up/build/_hatchmark/api/dashboards.json",
      "/sales/secret.txt",
      "/sales/state.json",
    ]) {
      const response = await raw(base, attempt);
      expect(response.status, attempt).toBe(404);
      expect(response.body, attempt).not.toMatch(/token|api-state/);
    }
    expect(await raw(base, "/latest/")).toMatchObject({ status: 200, body: "<h1>Sales</h1>" });
  });

  it("never follows a symlink out of the asset pool", async () => {
    const parent = await site({
      "secret.0123456789.js": "token",
      "build/sales/index.html": "x",
      "pool/hatchmark-periods.0123456789.js": "old()",
    });
    const pool = path.join(parent, "pool");
    await symlink(path.join(parent, "secret.0123456789.js"), path.join(pool, "leak.0123456789.js"));
    const base = await start(view(path.join(parent, "build"), pool));
    expect(await raw(base, "/_hatchmark/hatchmark-periods.0123456789.js")).toMatchObject({
      status: 200,
      body: "old()",
    });
    const leak = await raw(base, "/_hatchmark/leak.0123456789.js");
    expect(leak.status).toBe(404);
    expect(leak.body).not.toContain("token");
  });

  it("serves only immutable scripts and fonts with no dashboard data under the public prefix", async () => {
    const out = await serveBuild(path.join(EXAMPLES, "meridian-pay"));
    const base = await start(view(out));
    const state = await readFile(
      path.join(out, "_hatchmark", "api", "dashboards", "global_payments.json"),
      "utf8",
    );
    const title = JSON.parse(state).data.title as string;
    const walk = async (dir: string): Promise<string[]> =>
      (
        await Promise.all(
          (
            await readdir(path.join(out, dir), { withFileTypes: true })
          ).map((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`])),
        )
      ).flat();
    const files = await walk("_hatchmark");
    const shared: string[] = [];
    for (const file of files) {
      const name = file.slice("_hatchmark/".length);
      const response = await raw(base, `${PUBLIC_PREFIX}${name}`);
      if (response.status !== 200) {
        expect(response.status, name).toBe(404);
        continue;
      }
      shared.push(name);
      expect(name).toMatch(/^[A-Za-z0-9-]+\.[0-9a-f]{10}\.(js|woff2)$/);
      expect(response.headers["cache-control"], name).toBe("public, max-age=31536000, immutable");
      expect(response.body, name).not.toContain(title);
    }
    expect(shared.some((n) => n.startsWith("hatchmark-elements."))).toBe(true);
    expect(shared.some((n) => n.endsWith(".woff2"))).toBe(true);
    expect(files.filter((f) => f.startsWith("_hatchmark/api/")).length).toBeGreaterThan(0);
    for (const [alias, target] of [
      ["_HATCHMARK", "_hatchmark"],
      ["_Hatchmark", "_hatchmark"],
      ["_hatchmark/API", "api"],
      ["_hatchmark/Api", "api"],
    ] as const)
      await symlink(target, path.join(out, alias)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    for (const file of files.filter((f) => f.startsWith("_hatchmark/api/"))) {
      expect((await raw(base, `/${file}`)).status, file).toBe(404);
      expect((await raw(base, `/${encodeURI(file).replace("/api/", "/%61pi/")}`)).status).toBe(404);
      for (const cased of ["_HATCHMARK/API/", "_hatchmark/Api/", "_Hatchmark/api/"])
        expect((await raw(base, `/${file.replace("_hatchmark/api/", cased)}`)).status, cased).toBe(
          404,
        );
    }
    for (const attempt of [
      "api/dashboards.json",
      "manifest.json",
      "../api/dashboards.json",
      "x/y.0123456789.js",
    ])
      expect(
        (await raw(base, `${PUBLIC_PREFIX}${attempt}`)).status,
        attempt,
      ).toBeGreaterThanOrEqual(400);
    const alias = await raw(base, `${PUBLIC_PREFIX}elements.js`);
    expect(alias.status).toBe(302);
    expect(alias.headers.location).toMatch(/^\.\/hatchmark-elements\.[0-9a-f]{10}\.js$/);
  }, 120_000);
});
