import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createApi } from "../../src/serve/api.js";
import { EXAMPLES, serveBuild } from "./built.js";

interface Pick {
  id: string;
  keys: (string | null)[];
  more?: (string | number | boolean)[];
}

async function withSeveralNetworks(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-picks-"));
  const source = path.join(EXAMPLES, "meridian-pay");
  await cp(source, root, {
    recursive: true,
    filter: (file) => !file.startsWith(path.join(source, "dist")),
  });
  const file = path.join(root, "dashboards", "global_payments.yaml");
  const yaml = await readFile(file, "utf8");
  await writeFile(
    file,
    yaml.replace("    column: network\n", "    column: network\n    multiple: true\n"),
  );
  return root;
}

it.each([
  ["juniper-co", 0, [""]],
  ["meridian-pay", 1, [""]],
  ["meridian-pay with several networks", 1, ["", "network=Visa&network=Mastercard"]],
] as const)(
  "%s: a block's payload offers a pick exactly when it applies in that state",
  async (name, least, states) => {
    const copy = name.includes("several") ? await withSeveralNetworks() : undefined;
    const out = await serveBuild(copy ?? path.join(EXAMPLES, name));
    const api = createApi(
      { current: () => out, build: () => "b", freshness: () => undefined },
      { tokens: [], allowedOrigins: [] },
    );
    const server = createServer((req, res) => {
      void api(req, res, new URL(req.url ?? "/", "http://localhost"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as { port: number };
      const get = async (p: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1${p}`);
        return { status: res.status, body: await res.json() };
      };
      const offered: string[] = [];
      for (const d of (await get("/dashboards")).body.dashboards) {
        const info = (await get(`/dashboards/${d.name}`)).body;
        const columns = new Map<string, string[]>(
          (info.filters.picks ?? []).map((p: { id: string; options: string[] }) => [
            p.id,
            p.options,
          ]),
        );
        for (const state of states) {
          for (const block of info.blocks) {
            const at = `/dashboards/${d.name}/blocks/${block.id}`;
            const pick = (await get(`${at}?${state}`)).body.block.pick as Pick | undefined;
            if (pick === undefined) continue;
            expect(columns.has(pick.id), at).toBe(true);
            for (const key of pick.keys.filter((k) => k !== null).slice(0, 3)) {
              const query = new URLSearchParams(state);
              query.set(pick.id, key);
              const picked = await get(`${at}?${query}`);
              expect(picked.status, `${at}?${query}`).toBe(200);
              expect(picked.body.state.cleared, `${at}?${query}`).toBeUndefined();
              expect(picked.body.state.picks, `${at}?${query}`).toEqual({ [pick.id]: key });
            }
            const withheld = (columns.get(pick.id) ?? []).filter(
              (k) => !pick.keys.includes(k) && !(pick.more ?? []).some((v) => String(v) === k),
            );
            for (const key of withheld.slice(0, 3)) {
              const query = new URLSearchParams(state);
              query.set(pick.id, key);
              const picked = await get(`${at}?${query}`);
              expect(picked.status, `${at}?${query}`).toBe(200);
              expect(picked.body.state.picks, `${at}?${query}`).toBeUndefined();
            }
            offered.push(`${at}?${state}`);
          }
        }
      }
      expect(offered.length).toBeGreaterThanOrEqual(least);
    } finally {
      await new Promise((r) => server.close(r));
      if (copy) await rm(copy, { recursive: true, force: true });
    }
  },
  300_000,
);
