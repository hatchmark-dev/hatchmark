import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHandler } from "../../src/serve/http.js";

const swap = vi.hoisted(() => ({ file: "", run: undefined as undefined | (() => Promise<void>) }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    default: fs,
    realpath: async (file: string) => {
      const run = file === swap.file ? swap.run : undefined;
      if (run === undefined) return fs.realpath(file);
      swap.run = undefined;
      await run();
      const real = await fs.realpath(file);
      await run();
      return real;
    },
  };
});

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function get(base: string, pathname: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(`${base}${pathname}`, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

it("never serves a file that a symlink swapped in while the request was checked", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "hatchmark-serve-race-"));
  dirs.push(parent);
  const dir = path.join(parent, "build");
  const data = path.join(dir, "sales", "data.json");
  await mkdir(path.dirname(data), { recursive: true });
  await writeFile(path.join(parent, "secret.txt"), "token");
  await symlink(path.join(parent, "secret.txt"), data);
  let linked = true;
  swap.file = data;
  swap.run = async () => {
    await unlink(data);
    if (linked) await writeFile(data, "public");
    else await symlink(path.join(parent, "secret.txt"), data);
    linked = !linked;
  };
  const handler = createHandler({
    current: () => dir,
    assets: () => path.join(parent, "pool"),
    status: () => ({}),
    publicStatus: () => ({}),
  });
  const server = createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const response = await get(base, "/sales/data.json");
  expect(swap.run).toBeUndefined();
  expect(response.status).toBe(404);
  expect(response.body).not.toContain("token");
});
