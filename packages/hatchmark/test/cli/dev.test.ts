import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import palettes from "@hatchmark/render/themes/palettes.json" with { type: "json" };
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dev } from "../../src/cli/commands/dev.js";
import type { CommandContext } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { type DevServer, startDevServer } from "../../src/dev/server.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { copyProject, EXAMPLE } from "../node/fixture.js";

const hooks = vi.hoisted(() => ({
  read: undefined as undefined | ((file: string, text: string | undefined) => Promise<void>),
  unlink: undefined as undefined | ((file: string) => void),
}));

vi.mock("../../src/node/index.js", async (original) => {
  const mod = await original<typeof import("../../src/node/index.js")>();
  return {
    ...mod,
    nodeProjectHost: (...args: Parameters<typeof mod.nodeProjectHost>) => {
      const host = mod.nodeProjectHost(...args);
      return {
        ...host,
        readText: async (file: string) => {
          const text = await host.readText(file);
          await hooks.read?.(file, text);
          return text;
        },
      };
    },
  };
});

vi.mock("vite", async (original) => {
  const mod = await original<typeof import("vite")>();
  return {
    ...mod,
    createServer: async (...args: Parameters<typeof mod.createServer>) => {
      const vite = await mod.createServer(...args);
      vite.watcher.on("unlink", (file) => hooks.unlink?.(file));
      return vite;
    },
  };
});

interface HmrMessage {
  type: string;
  event?: string;
  data?: {
    dashboard?: string;
    cards?: { index: number; kpi?: number; html: string }[];
    periods?: string;
    overlay?: string;
    diagnostics?: { code: string }[];
  };
}

const copyExample = () => copyProject(EXAMPLE, "hatchmark-dev-");

async function connect(server: DevServer) {
  const url = new URL(server.url);
  const socket = new WebSocket(`ws://${url.host}/?token=${server.token}`, "vite-hmr");
  const messages: HmrMessage[] = [];
  const waiters: (() => void)[] = [];
  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)) as HmrMessage);
    for (const wake of waiters.splice(0)) wake();
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", reject);
  });
  return {
    messages,
    clear: () => messages.splice(0),
    async next(name: string, timeout = 15_000, dashboard?: string): Promise<HmrMessage> {
      const end = Date.now() + timeout;
      for (;;) {
        const found = messages.find(
          (m) =>
            m.type === "custom" &&
            m.event === name &&
            (dashboard === undefined || m.data?.dashboard === dashboard),
        );
        if (found) return found;
        if (Date.now() > end) {
          throw new Error(
            `no ${name} event; got ${JSON.stringify(messages.map((m) => m.event ?? m.type))}`,
          );
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 200);
        });
      }
    },
    close: () => socket.close(),
  };
}

describe("hatchmark dev", { timeout: 30_000 }, () => {
  let dir: string;
  let server: DevServer;
  let hmr: Awaited<ReturnType<typeof connect>>;
  const logs: string[] = [];
  const edit = async (file: string, change: (text: string) => string) => {
    const at = path.join(dir, file);
    const saved = `${dir}.edit`;
    await writeFile(saved, change(await readFile(at, "utf8")));
    await rename(saved, at);
  };
  const custom = () => hmr.messages.filter((m) => m.type === "custom").map((m) => m.event);

  beforeAll(async () => {
    dir = await copyExample();
    const started = await startDevServer({
      root: dir,
      port: 0,
      host: "127.0.0.1",
      log: (t) => logs.push(t),
    });
    if ("report" in started) throw new Error(JSON.stringify(started.report));
    server = started.server;
    hmr = await connect(server);
  }, 60_000);

  afterAll(async () => {
    hmr?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("serves every dashboard as hatchmark build writes it, plus the dev client", async () => {
    const out = path.join(dir, "built");
    expect(
      await run(["build", "--cwd", dir, "--out", "built", "--no-cache", "--json"], quietIO),
    ).toBe(0);
    const index = await fetch(new URL("/", server.url));
    expect(index.status).toBe(200);
    const indexHtml = await index.text();
    expect(indexHtml).toContain(': "./explorer/")');
    for (const name of ["sales", "trends"]) {
      const response = await fetch(new URL(`/${name}/`, server.url));
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('<script type="module" src="/@vite/client"></script>');
      const built = await readFile(path.join(out, name, "index.html"), "utf8");
      const stripped = html.replace(
        /<script type="application\/json" id="hm-dev">.*?<\/script>.*?(?=<\/head>)/s,
        "",
      );
      expect(stripped).toBe(built);
    }
    const redirect = await fetch(new URL("/sales", server.url), { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/sales/");
    const runtime = (await readdir(path.join(out, "_hatchmark"))).find((f) => f.endsWith(".js"));
    const asset = await fetch(new URL(`/_hatchmark/${runtime}`, server.url));
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe(
      await readFile(path.join(out, "_hatchmark", `${runtime}`), "utf8"),
    );
    const client = await fetch(new URL("/@id/virtual:hatchmark-dev-client", server.url));
    expect(client.status).toBe(200);
    const code = await client.text();
    expect(code).toContain("hatchmark:update");
    expect(code).toContain("createHotContext");
    const data = await fetch(new URL("/data/orders.csv", server.url));
    expect(data.status).not.toBe(200);
    await rm(out, { recursive: true, force: true });
    expect((await readdir(dir)).sort()).toEqual([
      "dashboards",
      "data",
      "generate.ts",
      "hatchmark.yaml",
      "metrics",
    ]);
  });

  it("pushes only the card whose title changed", async () => {
    hmr.clear();
    await edit("dashboards/sales.yaml", (t) =>
      t.replace("title: Revenue by channel\n", "title: Revenue by sales channel\n"),
    );
    const update = await hmr.next("hatchmark:update");
    expect(update.data?.dashboard).toBe("sales");
    expect(update.data?.cards).toHaveLength(1);
    expect(update.data?.cards?.[0]?.index).toBe(2);
    expect(update.data?.cards?.[0]?.html).toContain("Revenue by sales channel");
    await server.idle();
    expect(custom()).toEqual(["hatchmark:update"]);
  });

  it("picks up a second save that lands right after the first is rebuilt", async () => {
    for (const [first, second] of [
      ["Revenue by channel, draft", "Revenue by channel, final"],
      ["Revenue by channel, draft two", "Revenue by sales channel"],
    ]) {
      hmr.clear();
      await edit("dashboards/sales.yaml", (t) =>
        t.replace(/title: Revenue by (?:sales )?channel.*\n/, `title: ${first}\n`),
      );
      await hmr.next("hatchmark:update");
      hmr.clear();
      await edit("dashboards/sales.yaml", (t) =>
        t.replace(`title: ${first}\n`, `title: ${second}\n`),
      );
      const update = await hmr.next("hatchmark:update");
      expect(update.data?.cards?.[0]?.html).toContain(second);
      expect(await (await fetch(new URL("/sales/", server.url))).text()).toContain(second);
    }
  });

  it("pushes the KPIs and cards that show a metric whose label changed", async () => {
    hmr.clear();
    await edit("metrics/orders.yaml", (t) => t.replace("label: Orders\n", "label: Paid orders\n"));
    const update = await hmr.next("hatchmark:update", 15_000, "sales");
    await server.idle();
    expect(custom().every((e) => e === "hatchmark:update")).toBe(true);
    const sales = update.data?.cards ?? [];
    expect(sales.find((c) => c.index === 0)?.kpi).toBe(1);
    expect(sales.find((c) => c.index === 0)?.html).toContain("Paid orders");
    expect(sales.map((c) => c.index).sort()).toEqual([0, 3]);
  });

  it("re-runs the dashboards that read a data file when it changes, period data included", async () => {
    hmr.clear();
    await edit("data/orders.csv", (t) => {
      const lines = t.trimEnd().split("\n");
      const at = lines.findLastIndex((l) => l.includes(",paid,"));
      const cells = (lines[at] ?? "").split(",");
      cells[cells.length - 1] = "123.45";
      lines[at] = cells.join(",");
      return `${lines.join("\n")}\n`;
    });
    const update = await hmr.next("hatchmark:update", 15_000, "sales");
    const explorer = await hmr.next("hatchmark:update", 15_000, "explorer");
    expect(JSON.parse(explorer.data?.periods ?? "{}").presets).toBeDefined();
    await server.idle();
    expect(custom().every((e) => e === "hatchmark:update")).toBe(true);
    const sales = hmr.messages.find(
      (m) => m.event === "hatchmark:update" && m.data?.dashboard === "sales",
    );
    expect(update).toBeDefined();
    expect(sales?.data?.cards?.some((c) => c.index === 1)).toBe(true);
  });

  it("re-runs every dashboard that reads a data file shared by several sources", async () => {
    await edit("hatchmark.yaml", (t) =>
      t.replace(
        "    path: data/orders.csv\n",
        "    path: data/orders.csv\n  orders_alias:\n    type: csv\n    path: data/orders.csv\n",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await server.idle();
    hmr.clear();
    await edit("data/orders.csv", (t) => {
      const lines = t.trimEnd().split("\n");
      const at = lines.findLastIndex((l) => l.includes(",paid,"));
      const cells = (lines[at] ?? "").split(",");
      cells[cells.length - 1] = "234.56";
      lines[at] = cells.join(",");
      return `${lines.join("\n")}\n`;
    });
    await hmr.next("hatchmark:update", 15_000, "sales");
    await server.idle();
    const sales = hmr.messages.find(
      (m) => m.event === "hatchmark:update" && m.data?.dashboard === "sales",
    );
    expect(sales?.data?.cards?.some((c) => c.index === 1)).toBe(true);
  });

  it("shows check errors with their code, and clears them on the next good build", async () => {
    const good = await readFile(path.join(dir, "dashboards/sales.yaml"), "utf8");
    hmr.clear();
    await edit("dashboards/sales.yaml", (t) => t.replace("metric: orders\n", "metric: orderz\n"));
    const error = await hmr.next("hatchmark:error");
    expect(error.data?.diagnostics?.map((d) => d.code)).toContain("HM2003");
    expect(error.data?.overlay).toContain('id="hm-dev-overlay"');
    expect(error.data?.overlay).toMatch(/<span class="hm-dx-error">error\[HM2003\]<\/span>/);
    const page = await (await fetch(new URL("/sales/", server.url))).text();
    expect(page).toContain('id="hm-dev-overlay"');
    expect(logs.join("")).toContain("error[HM2003]");
    hmr.clear();
    await writeFile(path.join(dir, "dashboards/sales.yaml"), good);
    await hmr.next("hatchmark:ok");
    const after = await (await fetch(new URL("/sales/", server.url))).text();
    expect(after).not.toContain('id="hm-dev-overlay"');
  });

  it("shows YAML syntax errors", async () => {
    const good = await readFile(path.join(dir, "metrics/revenue.yaml"), "utf8");
    hmr.clear();
    await writeFile(
      path.join(dir, "metrics/revenue.yaml"),
      good.replace("label: Revenue", "label: Revenue: total"),
    );
    const error = await hmr.next("hatchmark:error");
    expect(error.data?.diagnostics?.map((d) => d.code)).toContain("HM1002");
    hmr.clear();
    await writeFile(path.join(dir, "metrics/revenue.yaml"), good);
    await hmr.next("hatchmark:ok");
  });

  it("reports a leftover hatchmark.json, and clears it when the file is deleted", async () => {
    hmr.clear();
    await writeFile(path.join(dir, "hatchmark.json"), "{}\n");
    const error = await hmr.next("hatchmark:error");
    expect(error.data?.diagnostics?.map((d) => d.code)).toEqual(["HM1007"]);
    hmr.clear();
    await rm(path.join(dir, "hatchmark.json"));
    await hmr.next("hatchmark:ok");
  });

  it("reloads the page on a structural change", async () => {
    hmr.clear();
    await edit("dashboards/sales.yaml", (t) =>
      t.replace("span: 8\n", "span: 6\n").replace("span: 4\n", "span: 6\n"),
    );
    const reload = await hmr.next("hatchmark:reload");
    expect(reload.data?.dashboard).toBe("sales");
    hmr.clear();
    await edit("dashboards/sales.yaml", (t) =>
      t.replace("title: Global sales\n", "title: Worldwide sales\n"),
    );
    await expect
      .poll(
        () =>
          hmr.messages.filter((m) => m.event === "hatchmark:reload").map((m) => m.data?.dashboard),
        { timeout: 15_000 },
      )
      .toEqual(expect.arrayContaining(["sales", "explorer", "trends"]));
    await server.idle();
    expect(custom()).not.toContain("hatchmark:update");
  });

  it("reloads the open pages of a removed dashboard and the index, and relinks the others", async () => {
    hmr.clear();
    await rename(
      path.join(dir, "dashboards/trends.yaml"),
      path.join(dir, "dashboards/renamed.yaml"),
    );
    await server.idle();
    await expect
      .poll(
        () =>
          hmr.messages.filter((m) => m.event === "hatchmark:reload").map((m) => m.data?.dashboard),
        { timeout: 15_000 },
      )
      .toEqual(expect.arrayContaining(["trends", "/"]));
    expect((await fetch(new URL("/trends/", server.url))).status).toBe(404);
    const sales = await (await fetch(new URL("/sales/", server.url))).text();
    expect(sales).toContain('href="../renamed/"');
    expect(sales).not.toContain('href="../trends/"');
  });

  it("reloads an open index page when the project name changes", async () => {
    hmr.clear();
    await edit("hatchmark.yaml", (t) =>
      t.replace("name: Global Sales\n", "name: Global Sales EU\n"),
    );
    await expect
      .poll(
        () =>
          hmr.messages.filter((m) => m.event === "hatchmark:reload").map((m) => m.data?.dashboard),
        {
          timeout: 15_000,
        },
      )
      .toContain("/");
    expect(await (await fetch(new URL("/", server.url))).text()).toContain("Global Sales EU");
  });

  it("paints pages with the palette and logo, and reloads every page when the logo changes", async () => {
    const logo = (fill: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="${fill}"/></svg>`;
    const reloads = () =>
      hmr.messages.filter((m) => m.event === "hatchmark:reload").map((m) => m.data?.dashboard);
    await writeFile(path.join(dir, "logo.svg"), logo("#5b6b80"));
    hmr.clear();
    await edit(
      "hatchmark.yaml",
      (t) => `${t.trimEnd()}\npalette: fern\nbrand:\n  logo: logo.svg\n`,
    );
    await expect.poll(reloads, { timeout: 15_000 }).toContain("/");
    const page = await (await fetch(new URL("/sales/", server.url))).text();
    expect(page).toContain(`src="data:image/svg+xml,${encodeURIComponent(logo("#5b6b80"))}"`);
    expect(page).toContain(`--hm-accent:${palettes.palettes.fern.color.light.accent}`);
    hmr.clear();
    await writeFile(path.join(dir, "logo.svg"), logo("#a03060"));
    await expect.poll(reloads, { timeout: 15_000 }).toEqual(expect.arrayContaining(["/", "sales"]));
    const encoded = encodeURIComponent(logo("#a03060"));
    expect(await (await fetch(new URL("/sales/", server.url))).text()).toContain(encoded);
  });

  it("watches a logo path written with backslashes", async () => {
    const logo = (fill: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle r="12" fill="${fill}"/></svg>`;
    const reloads = () =>
      hmr.messages.filter((m) => m.event === "hatchmark:reload").map((m) => m.data?.dashboard);
    await mkdir(path.join(dir, "art"), { recursive: true });
    await writeFile(path.join(dir, "art/logo.svg"), logo("#2f6b4f"));
    hmr.clear();
    await edit(
      "hatchmark.yaml",
      (t) =>
        `${t.replace(/\nbrand:\n {2}logo: .*\n/, "\n").trimEnd()}\nbrand:\n  logo: art\\logo.svg\n`,
    );
    await expect.poll(reloads, { timeout: 15_000 }).toContain("/");
    hmr.clear();
    await writeFile(path.join(dir, "art/logo.svg"), logo("#7a2f6b"));
    await expect.poll(reloads, { timeout: 15_000 }).toEqual(expect.arrayContaining(["/", "sales"]));
    expect(await (await fetch(new URL("/sales/", server.url))).text()).toContain(
      encodeURIComponent(logo("#7a2f6b")),
    );
  });

  describe("favicon", () => {
    const icon = (fill: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${fill}"/></svg>`;
    const reloads = () =>
      hmr.messages.filter((m) => m.event === "hatchmark:reload").map((m) => m.data?.dashboard);
    const href = async () =>
      /<link rel="icon" type="image\/svg\+xml" sizes="any" href="\.\.\/(_hatchmark\/favicon\.[0-9a-f]{10}\.svg)">/.exec(
        await (await fetch(new URL("/sales/", server.url))).text(),
      )?.[1];
    let first: string | undefined;

    it("links and serves the favicon when it is added", async () => {
      hmr.clear();
      await writeFile(path.join(dir, "favicon.svg"), icon("#171717"));
      await expect
        .poll(reloads, { timeout: 15_000 })
        .toEqual(expect.arrayContaining(["/", "sales"]));
      first = await href();
      expect(first).toBeDefined();
      const served = await fetch(new URL(`/${first}`, server.url));
      expect(served.headers.get("content-type")).toBe("image/svg+xml");
      expect(await served.text()).toBe(icon("#171717"));
    });

    it("relinks the favicon when it changes", async () => {
      hmr.clear();
      await writeFile(path.join(dir, "favicon.svg"), icon("#0f5499"));
      await expect
        .poll(reloads, { timeout: 15_000 })
        .toEqual(expect.arrayContaining(["/", "sales"]));
      const second = await href();
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
    });

    it("drops the favicon link when it is removed", async () => {
      hmr.clear();
      await rm(path.join(dir, "favicon.svg"));
      await expect
        .poll(reloads, { timeout: 15_000 })
        .toEqual(expect.arrayContaining(["/", "sales"]));
      expect(await href()).toBeUndefined();
    });
  });

  it("serves a page added in a folder at its path, and drops it when the file goes", async () => {
    hmr.clear();
    await mkdir(path.join(dir, "dashboards/finance"), { recursive: true });
    await writeFile(
      path.join(dir, "dashboards/finance/close.yaml"),
      await readFile(path.join(dir, "dashboards/sales.yaml"), "utf8"),
    );
    await hmr.next("hatchmark:reload", 15_000, "finance/close");
    await server.idle();
    const response = await fetch(new URL("/finance/close/", server.url));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toMatch(/="\.\.\/\.\.\/_hatchmark\//);
    expect(html).not.toMatch(/="\.\.\/_hatchmark\//);
    expect(html).toContain('href="../../sales/"');
    const redirect = await fetch(new URL("/finance/close", server.url), { redirect: "manual" });
    expect(redirect.headers.get("location")).toBe("/finance/close/");
    const themed = await fetch(new URL("/finance/close?theme=dark", server.url), {
      redirect: "manual",
    });
    expect(themed.headers.get("location")).toBe("/finance/close/?theme=dark");
    const sales = await (await fetch(new URL("/sales/", server.url))).text();
    expect(sales).toContain('href="../finance/close/"');

    hmr.clear();
    await rm(path.join(dir, "dashboards/finance"), { recursive: true });
    await hmr.next("hatchmark:reload", 15_000, "finance/close");
    await server.idle();
    const gone = await fetch(new URL("/finance/close/", server.url));
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain("dashboards/finance/close.yaml does not exist");
  });
});

const quietIO = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

describe("hatchmark dev command", () => {
  it("prints one JSON line with the URL when ready, then nothing more on stdout", async () => {
    const dir = await copyExample();
    const stdout: string[] = [];
    const ctx: CommandContext = {
      io: { ...quietIO, stdout: (t) => stdout.push(t) },
      root: dir,
      mode: "json",
      color: false,
      quiet: false,
    };
    let fetched = "";
    const result = await dev(
      ctx,
      { port: "0", host: "127.0.0.1", open: false },
      {
        start: startDevServer,
        stopped: async () => {
          const ready = JSON.parse(stdout[0] ?? "{}") as { url: string };
          fetched = await (await fetch(ready.url)).text();
        },
      },
    );
    expect(result).toMatchObject({ exitCode: 0, printed: true });
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0] ?? "")).toMatchObject({ format_version: "1", ok: true });
    expect(fetched).toContain("location.replace(");
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it("serves the same root page as build for a single-page project, and caches hashed fonts", async () => {
    const dir = await copyExample();
    const names = (await readdir(path.join(dir, "dashboards"))).sort();
    for (const name of names.slice(1)) await rm(path.join(dir, "dashboards", name));
    await rm(path.join(dir, "reports"), { recursive: true, force: true });
    const only = names[0]?.replace(/\.yaml$/, "");
    const started = await startDevServer({ root: dir, port: 0, host: "127.0.0.1", log: () => {} });
    if ("report" in started) throw new Error("no project");
    const { server } = started;
    try {
      const response = await fetch(new URL("/", server.url), { redirect: "manual" });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(`<a href="./${only}/index.html">`);
      const html = await (await fetch(new URL(`/${only}/`, server.url))).text();
      const font = /_hatchmark\/IBMPlexSans-[\w-]+\.[0-9a-f]{10}\.woff2/.exec(html)?.[0];
      const fontResponse = await fetch(new URL(`/${font}`, server.url));
      expect(fontResponse.status).toBe(200);
      expect(fontResponse.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("gives HM0006 and exit 3 when an explicit --port is taken", async () => {
    const dir = await copyExample();
    const first = await startDevServer({ root: dir, port: 0, host: "127.0.0.1", log: () => {} });
    if ("report" in first) throw new Error("no project");
    try {
      const port = new URL(first.server.url).port;
      const out: string[] = [];
      const err: string[] = [];
      const io = {
        ...quietIO,
        stdout: (t: string) => out.push(t),
        stderr: (t: string) => err.push(t),
      };
      const code = await run(
        ["dev", "--cwd", dir, "--port", port, "--host", "127.0.0.1", "--json"],
        io,
      );
      expect(code).toBe(3);
      expect(out).toHaveLength(1);
      expect(JSON.parse(out[0] ?? "").diagnostics[0]).toMatchObject({ code: "HM0006" });
      expect(err.join("")).not.toContain("internal error");
    } finally {
      await first.server.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects a bad port and a directory without hatchmark.yaml", async () => {
    const out: string[] = [];
    const io = { ...quietIO, stdout: (t: string) => out.push(t) };
    expect(await run(["dev", "--port", "nope", "--json"], io)).toBe(2);
    expect(JSON.parse(out[0] ?? "").diagnostics[0].code).toBe("HM0002");
    const empty = await mkdtemp(path.join(tmpdir(), "hatchmark-dev-empty-"));
    out.length = 0;
    expect(await run(["dev", "--cwd", empty, "--json"], io)).toBe(2);
    expect(JSON.parse(out[0] ?? "").ok).toBe(false);
    await rm(empty, { recursive: true, force: true });
  });

  it("lists dev in the help", async () => {
    const out: string[] = [];
    expect(await run(["--help", "--json"], { ...quietIO, stdout: (t) => out.push(t) })).toBe(0);
    expect(JSON.parse(out[0] ?? "").commands.map((c: { name: string }) => c.name)).toContain("dev");
  });
});

describe("hatchmark build output", () => {
  it("contains no Vite code, no HMR client and no dev hooks beyond the runtime's mount", async () => {
    const dir = await copyExample();
    expect(await run(["build", "--cwd", dir, "--json"], quietIO)).toBe(0);
    const out = path.join(dir, "dist");
    const files = (await readdir(out, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile() && /\.(?:html|js|json|txt)$/.test(e.name))
      .map((e) => path.join(e.parentPath, e.name));
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) {
      const text = await readFile(file, "utf8");
      expect(text, file).not.toMatch(/vite|import\.meta|__hmr|hmr|hm-dev|hatchmark:|dev-client/i);
    }
    const runtime = files.find((f) => /[/\\]hatchmark\.[0-9a-f]+\.js$/.test(f)) ?? "";
    expect(await readFile(runtime, "utf8")).toContain("window.hatchmark={mount:");
    await rm(dir, { recursive: true, force: true });
  }, 60_000);
});

describe("hatchmark dev after a failed rebuild", { timeout: 90_000 }, () => {
  it("re-runs every dashboard and reloads every page once a rebuild succeeds again", async () => {
    const dir = await copyExample();
    let failExecutor = false;
    let failRun = false;
    const ran: string[] = [];
    const started = await startDevServer({
      root: dir,
      port: 0,
      host: "127.0.0.1",
      log: () => {},
      deps: {
        createExecutor: async (options) => {
          if (failExecutor) throw new Error("executor unavailable");
          return createDuckDbExecutor(options);
        },
        runDashboard: async (project, name, executor, now) => {
          if (failRun) throw new Error("query failed");
          ran.push(name);
          return runDashboard(project, name, executor, now);
        },
      },
    });
    if ("report" in started) throw new Error(JSON.stringify(started.report));
    const { server } = started;
    const hmr = await connect(server);
    const trends = await readFile(path.join(dir, "dashboards/trends.yaml"), "utf8");
    const reloads = () =>
      hmr.messages
        .filter((m) => m.event === "hatchmark:reload")
        .map((m) => m.data?.dashboard)
        .sort();
    const all = ["/", "explorer", "sales", "trends"];
    try {
      failExecutor = true;
      const csv = path.join(dir, "data/orders.csv");
      await writeFile(csv, (await readFile(csv, "utf8")).concat("\n"));
      await hmr.next("hatchmark:error");
      await server.idle();
      failExecutor = false;
      ran.length = 0;
      hmr.clear();
      await writeFile(path.join(dir, "dashboards/second.yaml"), trends);
      await hmr.next("hatchmark:ok");
      await server.idle();
      expect(ran.sort()).toEqual(["explorer", "sales", "second", "trends"]);
      expect(reloads()).toEqual(expect.arrayContaining([...all, "second"]));

      failRun = true;
      hmr.clear();
      const metric = path.join(dir, "metrics/revenue.yaml");
      await writeFile(
        metric,
        (await readFile(metric, "utf8")).replace("label: Revenue", "label: Sales"),
      );
      await hmr.next("hatchmark:error");
      await server.idle();
      failRun = false;
      ran.length = 0;
      hmr.clear();
      await writeFile(path.join(dir, "dashboards/third.yaml"), trends);
      await hmr.next("hatchmark:ok");
      await server.idle();
      expect(ran.sort()).toEqual(["explorer", "sales", "second", "third", "trends"]);
      expect(reloads()).toEqual(expect.arrayContaining([...all, "second", "third"]));
    } finally {
      hmr.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Each copy of the explorer builds its category picks, with their period presets and day cubes.
  it("reloads every open page when the filters the pages share change, without re-running them", {
    timeout: 120_000,
  }, async () => {
    const dir = await copyExample();
    const ran: string[] = [];
    const started = await startDevServer({
      root: dir,
      port: 0,
      host: "127.0.0.1",
      log: () => {},
      deps: {
        createExecutor: createDuckDbExecutor,
        runDashboard: async (project, name, executor, now) => {
          ran.push(name);
          return runDashboard(project, name, executor, now);
        },
      },
    });
    if ("report" in started) throw new Error(JSON.stringify(started.report));
    const { server } = started;
    const hmr = await connect(server);
    try {
      const explorer = path.join(dir, "dashboards/explorer.yaml");
      await writeFile(path.join(dir, "dashboards/copy.yaml"), await readFile(explorer, "utf8"));
      await hmr.next("hatchmark:reload", 45_000, "copy");
      await server.idle();
      const keep = async () => {
        const html = await (await fetch(new URL("/explorer/", server.url))).text();
        return JSON.parse(html.match(/data-hm-pages[^>]*>(.*?)<\/script>/)?.[1] ?? "{}").copy;
      };
      expect(await keep()).toContain("period");
      ran.length = 0;
      hmr.clear();
      const copy = path.join(dir, "dashboards/copy.yaml");
      await writeFile(copy, (await readFile(copy, "utf8")).replace("id: period", "id: window"));
      await hmr.next("hatchmark:reload", 45_000, "explorer");
      await server.idle();
      expect(ran).toEqual(["copy"]);
      for (const name of ["/", "copy", "explorer", "sales", "trends"]) {
        await hmr.next("hatchmark:reload", 45_000, name);
      }
      expect(await keep()).not.toContain("period");
    } finally {
      hmr.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("hatchmark dev while a save leaves files empty", { timeout: 120_000 }, () => {
  const slow = 45_000;
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const open = async (options: Partial<Parameters<typeof startDevServer>[0]> = {}) => {
    const dir = await copyExample();
    const started = await startDevServer({
      root: dir,
      port: 0,
      host: "127.0.0.1",
      log: () => {},
      ...options,
    });
    if ("report" in started) throw new Error(JSON.stringify(started.report));
    const hmr = await connect(started.server);
    return {
      dir,
      server: started.server,
      hmr,
      file: (name: string) => path.join(dir, name),
      events: () => hmr.messages.filter((m) => m.type === "custom").map((m) => m.event),
      close: async () => {
        hmr.close();
        await started.server.close();
        await rm(dir, { recursive: true, force: true });
        await rm(`${dir}.edit`, { force: true });
      },
    };
  };

  const rows: {
    name: string;
    wait?: number;
    run(dev: Awaited<ReturnType<typeof open>>, sales: string, saved: string): Promise<void>;
  }[] = [
    {
      name: "content, empty, content: holds the last content, then pushes the update",
      wait: 60_000,
      async run(dev, sales, saved) {
        await writeFile(sales, "");
        await delay(300);
        await writeFile(
          sales,
          saved.replace("title: Revenue by channel\n", "title: Channel revenue\n"),
        );
        await dev.hmr.next("hatchmark:update", slow, "sales");
        await dev.server.idle();
        expect(dev.events()).toEqual(["hatchmark:update"]);
        expect(await (await fetch(new URL("/sales/", dev.server.url))).text()).toContain(
          "Channel revenue",
        );
      },
    },
    {
      name: "content, empty, expired: reports HM1002",
      async run(dev, sales) {
        await writeFile(sales, "");
        const error = await dev.hmr.next("hatchmark:error", slow);
        expect(error.data?.diagnostics?.map((d) => d.code)).toContain("HM1002");
      },
    },
    {
      name: "content, missing, empty recreation: no stale chart, and HM1002",
      wait: 60_000,
      async run(dev, sales) {
        const url = new URL("/sales/", dev.server.url);
        await rm(sales);
        await dev.hmr.next("hatchmark:reload", slow, "sales");
        expect((await fetch(url)).status).toBe(404);
        dev.hmr.clear();
        await writeFile(sales, "", { flag: "wx" });
        const error = await dev.hmr.next("hatchmark:error", slow);
        expect(error.data?.diagnostics?.map((d) => d.code)).toContain("HM1002");
        expect(await (await fetch(url)).text()).not.toContain("Revenue by channel");
      },
    },
    {
      name: "failed rebuild, empty: not held",
      wait: 60_000,
      async run(dev, sales, saved) {
        await writeFile(`${dev.dir}.edit`, saved.replace("metric: orders\n", "metric: orderz\n"));
        await rename(`${dev.dir}.edit`, sales);
        await dev.hmr.next("hatchmark:error", slow);
        await dev.server.idle();
        dev.hmr.clear();
        await writeFile(sales, "");
        const error = await dev.hmr.next("hatchmark:error", slow);
        expect(error.data?.diagnostics?.map((d) => d.code)).toContain("HM1002");
      },
    },
    {
      name: "content, empty before its own event reaches a rebuild: held",
      wait: 60_000,
      async run(dev, sales, saved) {
        const other = dev.file("metrics/refunded_orders.yaml");
        try {
          hooks.read = async (file) => {
            if (file !== "hatchmark.yaml") return;
            hooks.read = undefined;
            await writeFile(other, "");
          };
          await writeFile(
            `${dev.dir}.edit`,
            saved.replace("title: Revenue by channel\n", "title: Sales by channel\n"),
          );
          await rename(`${dev.dir}.edit`, sales);
          const update = await dev.hmr.next("hatchmark:update", slow, "sales");
          expect(update.data?.cards?.[0]?.html).toContain("Sales by channel");
          await dev.server.idle();
          expect(dev.events()).toEqual(["hatchmark:update"]);
        } finally {
          hooks.read = undefined;
        }
      },
    },
    {
      name: "read in flight across unlink and empty recreation: not held",
      wait: 60_000,
      async run(dev, sales) {
        const trends = dev.file("dashboards/trends.yaml");
        let release = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        try {
          const captured = new Promise<string | undefined>((resolve) => {
            hooks.read = async (file, text) => {
              if (file !== "dashboards/sales.yaml") return;
              hooks.read = undefined;
              resolve(text);
              await released;
            };
          });
          const unlinked = new Promise<void>((resolve) => {
            hooks.unlink = (file) => {
              if (path.basename(file) === "sales.yaml") resolve();
            };
          });
          await writeFile(
            `${dev.dir}.edit`,
            (await readFile(trends, "utf8")).replace(/^title:.*$/m, "title: Trends over time"),
          );
          await rename(`${dev.dir}.edit`, trends);
          expect(await captured).toContain("Revenue by channel");
          await rm(sales);
          await unlinked;
          await writeFile(sales, "", { flag: "wx" });
          release();
          await dev.server.idle();
          const error = await dev.hmr.next("hatchmark:error", slow);
          expect(error.data?.diagnostics?.map((d) => d.code)).toContain("HM1002");
        } finally {
          release();
          hooks.read = undefined;
          hooks.unlink = undefined;
        }
      },
    },
  ];

  it.each(rows)("$name", async ({ wait, run }) => {
    const dev = await open(wait === undefined ? {} : { emptySaveWaitMs: wait });
    try {
      const sales = dev.file("dashboards/sales.yaml");
      await run(dev, sales, await readFile(sales, "utf8"));
    } finally {
      await dev.close();
    }
  });

  it("pushes an edit saved together with files that are still empty", async () => {
    const dev = await open({ emptySaveWaitMs: 60_000 });
    try {
      const sales = dev.file("dashboards/sales.yaml");
      const edited = (await readFile(sales, "utf8")).replace(
        "title: Revenue by channel\n",
        "title: Sales by channel\n",
      );
      await writeFile(`${dev.dir}.edit`, edited);
      await Promise.all([
        writeFile(dev.file("metrics/placed_orders.yaml"), ""),
        writeFile(dev.file("metrics/refunded_orders.yaml"), ""),
        rename(`${dev.dir}.edit`, sales),
      ]);
      const update = await dev.hmr.next("hatchmark:update", slow, "sales");
      expect(update.data?.cards?.[0]?.html).toContain("Sales by channel");
      await dev.server.idle();
      expect(dev.events()).toEqual(["hatchmark:update"]);
    } finally {
      await dev.close();
    }
  });

  it("serves pages while files saved one after another are still empty", async () => {
    const dev = await open({ emptySaveWaitMs: 60_000 });
    try {
      for (const name of ["placed_orders", "refunded_orders", "customers"]) {
        await writeFile(dev.file(`metrics/${name}.yaml`), "");
        await delay(150);
      }
      const response = await fetch(new URL("/sales/", dev.server.url));
      expect(await response.text()).toContain("Revenue by channel");
      expect(dev.events()).toEqual([]);
    } finally {
      await dev.close();
    }
  });

  it("rewrites after expiry do not turn the next save that empties the file into an error", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enter = (_text: string | undefined) => {};
    const entered = new Promise<string | undefined>((resolve) => {
      enter = resolve;
    });
    let pause = false;
    const dev = await open({
      emptySaveWaitMs: 5_000,
      deps: {
        createExecutor: createDuckDbExecutor,
        runDashboard: async (project, name, executor, now) => {
          if (pause && name === "trends") {
            pause = false;
            enter(project.dashboards.get("sales")?.document.text);
            await held;
          }
          return runDashboard(project, name, executor, now);
        },
      },
    });
    try {
      const sales = dev.file("dashboards/sales.yaml");
      const trends = dev.file("dashboards/trends.yaml");
      const saved = await readFile(sales, "utf8");
      await writeFile(
        `${dev.dir}.edit`,
        (await readFile(trends, "utf8")).replace(/^title:.*$/m, "title: Trends over time"),
      );
      pause = true;
      await writeFile(sales, "");
      await rename(`${dev.dir}.edit`, trends);
      expect(await entered).toBe(saved);
      await delay(5_500);
      await writeFile(sales, saved);
      await delay(200);
      release();
      await dev.server.idle();
      expect(dev.events()).not.toContain("hatchmark:error");

      dev.hmr.clear();
      await writeFile(sales, "");
      await delay(300);
      await writeFile(
        sales,
        saved.replace("title: Revenue by channel\n", "title: Channel revenue\n"),
      );
      const update = await dev.hmr.next("hatchmark:update", slow, "sales");
      expect(update.data?.cards?.[0]?.html).toContain("Channel revenue");
      await dev.server.idle();
      expect(dev.events()).toEqual(["hatchmark:update"]);
    } finally {
      release();
      await dev.close();
    }
  });
});
