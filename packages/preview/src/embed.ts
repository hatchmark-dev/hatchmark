import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "../../hatchmark/src/serve/api.js";

const DASHBOARD = "global_payments";
const API = "/api/v1";

/** Sorted query parameters, so the page's requests and the recorded answers name a state alike. */
function stateKey(path: string, params: URLSearchParams): string {
  const sorted = new URLSearchParams([...params].sort(([a], [b]) => a.localeCompare(b)));
  const search = sorted.toString();
  return search ? `${path}?${search}` : path;
}

const WORKER = `const answers = fetch("./answers.json").then((r) => r.json());
const api = new URL("./api/v1/", self.registration.scope).href;
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!url.href.startsWith(api)) return;
  const params = [...url.searchParams].sort(([a], [b]) => a.localeCompare(b));
  const search = new URLSearchParams(params).toString();
  const key = url.href.slice(api.length).split("?")[0] + (search ? "?" + search : "");
  event.respondWith(
    answers.then((all) => {
      const answer = all[key];
      return answer
        ? new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ diagnostics: [{ code: "HM0002", message: "the preview recorded no answer for " + key }] }), { status: 404, headers: { "content-type": "application/json" } });
    }),
  );
});
`;

function page(blocks: readonly string[], elements: string): string {
  const chart = (id: string) => `<hatchmark-chart block="${DASHBOARD}.${id}"></hatchmark-chart>`;
  const [kpis, rest] = [
    blocks.filter((b) => b.startsWith("kpi_")),
    blocks.filter((b) => !b.startsWith("kpi_")),
  ];
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Embedded charts</title>
    <style>
      html { color-scheme: light; }
      html[data-theme="dark"] { color-scheme: dark; }
      body { margin: 0 auto; max-width: 1100px; padding: 24px 16px; font-family: system-ui, sans-serif; }
      hatchmark-scope { display: grid; gap: 16px; }
      .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; }
      .wide { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
      p { margin: 0 0 16px; }
    </style>
  </head>
  <body>
    <h1>Meridian Pay payments</h1>
    <p>Charts from a dashboard placed in a plain HTML page with <code>&lt;hatchmark-chart&gt;</code>. Click a country or a region to filter the other charts.</p>
    <p>Picked: <output id="picked">nothing</output></p>
    <hatchmark-scope theme="auto">
      <div class="grid">${kpis.map(chart).join("")}</div>
      <div class="wide">${rest.map(chart).join("")}</div>
    </hatchmark-scope>
    <script type="module">
      const scope = document.querySelector("hatchmark-scope");
      const picked = document.getElementById("picked");
      scope.addEventListener("hatchmark-pick", (event) => {
        const picks = Object.entries(event.detail.picks.${DASHBOARD} ?? {});
        picked.textContent = picks.map(([id, value]) => id + ": " + value).join(", ") || "nothing";
      });
      await navigator.serviceWorker.register("./worker.js");
      if (!navigator.serviceWorker.controller)
        await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
      scope.setAttribute("endpoint", new URL("./api/v1", location.href).href);
      await import(${JSON.stringify(`./_hatchmark/${elements}`)});
    </script>
  </body>
</html>
`;
}

/**
 * Writes a page that embeds every block of the Meridian Pay example with the elements served from
 * its build, and the API answers for every pick it offers, recorded from serve's API.
 */
export async function buildEmbed(serveBuild: string, project: string, out: string): Promise<void> {
  const build = mkdtempSync(join(tmpdir(), "hatchmark-preview-embed-"));
  try {
    const report = JSON.parse(
      execFileSync(process.execPath, [serveBuild, project, build], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      }),
    );
    if (!report.ok)
      throw new Error(`hatchmark build failed: ${JSON.stringify(report.diagnostics)}`);
    const api = createApi(
      {
        current: () => build,
        build: () => report.build,
        freshness: () => ({ updatedAt: "2026-11-01T06:00:00.000Z", late: false }),
      },
      { tokens: [], allowedOrigins: [] },
    );
    const server = createServer(async (req, res) => {
      if (!(await api(req, res, new URL(req.url ?? "/", "http://localhost")))) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${API}/`;
    try {
      const read = async (key: string) => {
        const response = await fetch(base + key);
        return { status: response.status, body: await response.text() };
      };
      const info = JSON.parse((await read(`dashboards/${DASHBOARD}`)).body) as {
        filters: { picks?: { id: string; options: string[] }[] };
        blocks: { id: string }[];
      };
      const states = [
        new URLSearchParams(),
        ...(info.filters.picks ?? []).flatMap((pick) =>
          pick.options.map((option) => new URLSearchParams([[pick.id, option]])),
        ),
      ];
      const answers: Record<string, { status: number; body: string }> = {};
      for (const { id } of info.blocks) {
        for (const params of states) {
          const key = stateKey(`dashboards/${DASHBOARD}/blocks/${encodeURIComponent(id)}`, params);
          const answer = await read(key);
          if (answer.status !== 200)
            throw new Error(`${key} answered ${answer.status}: ${answer.body}`);
          answers[key] = answer;
        }
      }
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out, { recursive: true });
      cpSync(join(build, "_hatchmark"), join(out, "_hatchmark"), {
        recursive: true,
        filter: (path) => !path.startsWith(join(build, "_hatchmark", "api")),
      });
      const elements = readdirSync(join(out, "_hatchmark")).find((name) =>
        /^hatchmark-elements\.[0-9a-f]{10}\.js$/.test(name),
      );
      if (elements === undefined) throw new Error("the build has no element script");
      writeFileSync(join(out, "answers.json"), JSON.stringify(answers));
      writeFileSync(join(out, "worker.js"), WORKER);
      writeFileSync(
        join(out, "index.html"),
        page(
          info.blocks.map((b) => b.id),
          elements,
        ),
      );
    } finally {
      server.close();
    }
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
}
