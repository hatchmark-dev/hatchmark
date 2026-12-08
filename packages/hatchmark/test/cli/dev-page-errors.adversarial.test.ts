import { readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DevServer, startDevServer } from "../../src/dev/server.js";
import { copyProject, EXAMPLE } from "../node/fixture.js";

interface Message {
  type: string;
  event?: string;
}

const PAGES = ["sales/", "trends/", "explorer/"];

describe("dev edits that break and fix pages", { timeout: 120_000 }, () => {
  let dir: string;
  let server: DevServer;
  let socket: WebSocket;
  const messages: Message[] = [];

  const edit = async (file: string, from: string, to: string) => {
    const at = path.join(dir, file);
    const before = await readFile(at, "utf8");
    const after = before.replace(from, to);
    if (after === before) throw new Error(`no change in ${file}`);
    await writeFile(`${dir}.edit`, after);
    await rename(`${dir}.edit`, at);
  };
  const settle = async (done = ["hatchmark:ok", "hatchmark:error"]) => {
    const end = Date.now() + 20_000;
    while (!messages.some((m) => done.includes(m.event ?? ""))) {
      if (Date.now() > end) throw new Error("no rebuild event");
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 1500));
    messages.splice(0);
    const pages: Record<string, { overlay: boolean; codes: string[] }> = {};
    for (const page of PAGES) {
      const html = await (await fetch(new URL(`/${page}`, server.url))).text();
      pages[page] = {
        overlay: html.includes('id="hm-dev-overlay"'),
        codes: [...new Set([...html.matchAll(/error\[(HM\d+)\]/g)].map((m) => m[1] as string))],
      };
    }
    return pages;
  };
  const clean = (pages: Record<string, { overlay: boolean }>) =>
    Object.fromEntries(PAGES.map((p) => [p, pages[p]?.overlay]));
  const ALL_CLEAN = Object.fromEntries(PAGES.map((p) => [p, false]));

  beforeAll(async () => {
    dir = await copyProject(EXAMPLE, "hatchmark-dev-errors-");
    const started = await startDevServer({ root: dir, port: 0, host: "127.0.0.1", log: () => {} });
    if ("report" in started) throw new Error(JSON.stringify(started.report));
    server = started.server;
    const url = new URL(server.url);
    socket = new WebSocket(`ws://${url.host}/?token=${server.token}`, "vite-hmr");
    socket.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data)) as Message));
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", reject);
    });
  }, 60_000);

  afterAll(async () => {
    socket?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("shows each broken page's error until it is fixed, and clears every page once all are", async () => {
    await edit("dashboards/sales.yaml", "metric: orders\n", "metric: orderz\n");
    const salesBroken = await settle();
    expect(salesBroken["sales/"]?.codes).toContain("HM2003");

    await edit("dashboards/trends.yaml", "metric: orders\n", "metric: orderz\n");
    expect((await settle())["trends/"]?.codes).toContain("HM2003");

    await edit("dashboards/sales.yaml", "metric: orderz\n", "metric: orders\n");
    const salesFixed = await settle();
    expect(salesFixed["trends/"]?.codes).toContain("HM2003");

    await edit("dashboards/trends.yaml", "metric: orderz\n", "metric: orders\n");
    expect(clean(await settle())).toEqual(ALL_CLEAN);
  });

  it("shows an error in a shared metric and clears it once fixed", async () => {
    await edit("metrics/revenue.yaml", "column: amount\n", "column: amountz\n");
    const broken = await settle();
    expect(PAGES.some((p) => broken[p]?.overlay)).toBe(true);
    await edit("metrics/revenue.yaml", "column: amountz\n", "column: amount\n");
    expect(clean(await settle())).toEqual(ALL_CLEAN);
  });

  it("clears every page once an added broken page is fixed, and after it is removed", async () => {
    const extra = path.join(dir, "dashboards/extra.yaml");
    await writeFile(extra, "title: Extra\nblocks:\n  - type: kpi\n    metric: nope\n");
    await settle();
    await writeFile(extra, "title: Extra\nblocks:\n  - type: kpi\n    metric: revenue\n");
    expect(clean(await settle())).toEqual(ALL_CLEAN);
    await unlink(extra);
    expect(clean(await settle(["hatchmark:ok", "hatchmark:error", "hatchmark:reload"]))).toEqual(
      ALL_CLEAN,
    );
  });
});
