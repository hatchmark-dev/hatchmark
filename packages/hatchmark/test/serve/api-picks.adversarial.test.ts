import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePageState } from "../../src/compiler/page-state.js";
import { createApi } from "../../src/serve/api.js";
import type { ApiDashboard } from "../../src/serve/api-files.js";
import { apiDashboards, serveBuild } from "./built.js";
import { paymentsProject, removePaymentsProjects } from "./payments-fixture.js";

const FULL = process.env.HM_SWEEP === "full";
const DASHBOARDS = ["global_payments", "picks", "ranges"];

interface Answer {
  status: number;
  body: {
    state: { picks?: Record<string, string>; cleared?: string };
    block: { pick?: { id: string; keys: (string | null)[] } };
    diagnostics?: { code: string; message: string }[];
  };
}

interface Info {
  filters: {
    selects?: { id: string; options: string[] }[];
    picks?: { id: string; options: string[] }[];
  };
  blocks: { id: string }[];
}

let server: Server;
let base = "";
const pages = new Map<string, ApiDashboard>();
const cache = new Map<string, Promise<Answer>>();

const get = (p: string): Promise<Answer> => {
  let answer = cache.get(p);
  if (answer === undefined) {
    answer = fetch(`${base}${p}`).then(async (res) => ({
      status: res.status,
      body: await res.json(),
    }));
    cache.set(p, answer);
  }
  return answer;
};

const sample = <T>(items: T[], every: number): T[] =>
  FULL ? items : items.filter((_, i) => i % every === 0 || i === items.length - 1);

async function states(name: string) {
  const info = (await get(`/dashboards/${name}`)).body as unknown as Info;
  let headers: Record<string, string>[] = [{}];
  for (const s of info.filters.selects ?? [])
    headers = headers.flatMap((h) => [h, ...s.options.map((o) => ({ ...h, [s.id]: o }))]);
  const columns = info.filters.picks ?? [];
  const picks: ([string, string] | undefined)[] = [
    undefined,
    ...columns.flatMap((c) => sample(c.options, 9).map((k): [string, string] => [c.id, k])),
  ];
  return { info, columns, headers: sample(headers, 5), picks };
}

const query = (header: Record<string, string>, pick?: [string, string]) => {
  const params = new URLSearchParams(header);
  if (pick) params.set(pick[0], pick[1]);
  return params;
};

beforeAll(async () => {
  const out = await serveBuild(await paymentsProject());
  for (const page of (await apiDashboards(out)).pages) pages.set(page.data.name, page);
  const api = createApi(
    { current: () => out, build: () => "b", freshness: () => undefined },
    { tokens: [], allowedOrigins: [] },
  );
  server = createServer((req, res) => {
    void api(req, res, new URL(req.url ?? "/", "http://localhost"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
}, 180_000);

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await removePaymentsProjects();
});

describe.each(DASHBOARDS)(
  `picks on %s across header selects and picks already applied (HM_SWEEP=full for every state)`,
  (name) => {
    it("offers a key exactly when a request for it applies it, as the page's own state lookup says", async () => {
      const page = pages.get(name) as ApiDashboard;
      const { headers, picks } = await states(name);
      let checked = 0;
      for (const header of headers)
        for (const pick of picks) {
          const params = query(header, pick);
          const truth = resolvePageState(page, params);
          if ("problem" in truth || truth.cleared !== undefined) continue;
          for (const block of truth.data.blocks) {
            const expected = (block as { pick?: { id: string; keys: (string | null)[] } }).pick;
            if (expected === undefined) continue;
            const at = `/dashboards/${name}/blocks/${block.id}`;
            const shown = await get(`${at}?${params}`);
            expect(shown.status, `${at}?${params}`).toBe(200);
            const offered = shown.body.block.pick?.keys ?? [];
            for (const key of expected.keys) {
              if (key === null || key === "") continue;
              const picked = query(header, [expected.id, key]);
              const answer = await get(`${at}?${picked}`);
              const applies =
                answer.status === 200 && answer.body.state.picks?.[expected.id] === key;
              expect(offered.includes(key), `${key} offered in ${at}?${params}`).toBe(applies);
              checked++;
            }
          }
        }
      expect(checked).toBeGreaterThan(FULL ? 1000 : 50);
    }, 600_000);

    it("answers every click on an offered key under another pick or a header select, and offers only the dashboard's own keys", async () => {
      const { info, columns, headers, picks } = await states(name);
      const options = new Map(columns.map((c) => [c.id, c.options]));
      let clicks = 0;
      for (const header of headers)
        for (const pick of picks)
          for (const block of info.blocks) {
            const at = `/dashboards/${name}/blocks/${block.id}`;
            const params = query(header, pick);
            const state = await get(`${at}?${params}`);
            expect(state.status, `${at}?${params}`).toBe(200);
            const offered = state.body.block.pick;
            if (offered === undefined || state.body.state.cleared !== undefined) continue;
            for (const key of offered.keys) {
              if (key === null || key === "") continue;
              expect(options.get(offered.id) ?? [], `${at}?${params}`).toContain(key);
              const clicked = query(header, [offered.id, key]);
              const answer = await get(`${at}?${clicked}`);
              expect(answer.status, `${at}?${clicked} under ${params}`).toBe(200);
              expect(answer.body.diagnostics ?? []).toEqual([]);
              clicks++;
            }
          }
      expect(clicks).toBeGreaterThan(FULL ? 1000 : 50);
    }, 600_000);
  },
);
