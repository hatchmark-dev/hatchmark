import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DatabaseError } from "../../src/node/database.js";
import { loadStripe, syncStripe } from "../../src/node/stripe.js";
import type { DatabaseSource } from "../../src/spec/index.js";
import { type Account, serveAccount, simulate } from "./stripe-sim.js";

vi.setConfig({ testTimeout: 300_000 });
type StripeSource = Extract<DatabaseSource, { type: "stripe" }>;
const KEY = "rk_test_hmFixtureKey0123456";
const DAY = 86_400;
const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of closers.splice(0)) await c();
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function setup(acct: Account, at: number, skew = 0, key = KEY) {
  const fake = await serveAccount(acct, at);
  closers.push(fake.close);
  const state = await mkdtemp(path.join(tmpdir(), "hatchmark-stripe-sync-"));
  roots.push(state);
  const source: StripeSource = { type: "stripe", env: "STRIPE_KEY", host: fake.origin };
  const options = {
    name: "billing",
    source,
    key,
    env: {},
    state,
    rate: 10_000,
    now: () => fake.at + skew,
    sleep: async () => {},
  };
  return { fake, state, options };
}
type Options = Awaited<ReturnType<typeof setup>>["options"];

async function read(options: Options, sql: string, threads?: number) {
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  try {
    await c.run("SET TimeZone = 'UTC'");
    if (threads !== undefined) await c.run(`SET threads = ${threads}`);
    await loadStripe(c, { ...options, rows: false, statement: sql });
    return (await c.runAndReadAll("SELECT * FROM hm_stripe")).getRowObjectsJS() as Record<
      string,
      unknown
    >[];
  } finally {
    c.closeSync();
    instance.closeSync();
  }
}
const mirror = async (o: Options) =>
  (await read(o, "SELECT kind, id, body FROM hm_mirror.hm_objects ORDER BY kind, id")).map(
    (r) => `${r.kind} ${r.id} ${r.body}`,
  );

const diff = (a: string[], b: string[]) => {
  const sa = new Set(a);
  const sb = new Set(b);
  return {
    missing: b.filter((x) => !sa.has(x)).map((x) => x.slice(0, 60)),
    extra: a.filter((x) => !sb.has(x)).map((x) => x.slice(0, 60)),
  };
};

describe("sync attacks", () => {
  for (const skew of [0, 900])
    it(`client clock ${skew} s ahead of Stripe: incremental equals full`, async () => {
      const acct = simulate({ customers: 60, seed: 11 });
      const late = acct.events.filter(
        (e) => e.created > acct.end - 25 * DAY && e.created < acct.end - 2 * DAY,
      );
      const counts = new Map<string, number>();
      for (const e of acct.events) {
        const id = String((e.object as { id?: unknown }).id);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      const target = late.find((e) => counts.get(String((e.object as { id?: unknown }).id)) === 1);
      expect(target).toBeDefined();
      const first = (target?.created ?? 0) - 1;
      const skewed = await setup(acct, first, skew);
      await syncStripe(skewed.options);
      skewed.fake.at = acct.end;
      await syncStripe(skewed.options);
      const full = await setup(acct, acct.end);
      await syncStripe(full.options);
      const d = diff(await mirror(skewed.options), await mirror(full.options));
      expect(d, `event ${target?.type} at ${target?.created}`).toEqual({ missing: [], extra: [] });
    });

  it("objects change while the first sync is listing: the next sync converges", async () => {
    const acct = simulate({ customers: 60, seed: 11 });
    const moving = await setup(acct, acct.end - 10 * DAY);
    moving.fake.fault = (_r, nth) => {
      if (nth % 5 === 0) moving.fake.at += 3 * 3600;
      return undefined;
    };
    await syncStripe(moving.options);
    delete moving.fake.fault;
    const at = moving.fake.at;
    moving.fake.at = at + 60;
    await syncStripe(moving.options);
    const full = await setup(acct, at + 60);
    await syncStripe(full.options);
    expect(diff(await mirror(moving.options), await mirror(full.options))).toEqual({
      missing: [],
      extra: [],
    });
  });

  it("interrupted many times by 5xx bursts and 429 storms, then resumed, equals a clean sync", async () => {
    const acct = simulate({ customers: 60, seed: 11 });
    const ref = await setup(acct, acct.end);
    await syncStripe(ref.options);
    const broken = await setup(acct, acct.end);
    let rnd = 12345;
    const next = () => {
      rnd = (rnd * 1103515245 + 12345) & 0x7fffffff;
      return rnd / 0x7fffffff;
    };
    let storm = 0;
    let kind503 = false;
    broken.fake.fault = () => {
      if (storm > 0) {
        storm--;
        return kind503
          ? { status: 503, body: { error: { message: `down ${KEY}` } } }
          : {
              status: 429,
              body: { error: { message: "Too many requests" } },
              headers: { "retry-after": "1" },
            };
      }
      if (next() < 0.15) {
        kind503 = next() < 0.5;
        storm = kind503 ? 4 + Math.floor(next() * 6) : 7 + Math.floor(next() * 10);
      }
      return undefined;
    };
    let failures = 0;
    for (let i = 0; i < 60; i++) {
      const error = await syncStripe(broken.options).then(
        () => undefined,
        (e: unknown) => e,
      );
      if (error === undefined) break;
      failures++;
      expect(error).toBeInstanceOf(DatabaseError);
      expect(String((error as Error).message)).not.toContain(KEY);
    }
    delete broken.fake.fault;
    expect(failures).toBeGreaterThan(0);
    console.log(`resumed after ${failures} failed runs`);
    expect(diff(await mirror(broken.options), await mirror(ref.options))).toEqual({
      missing: [],
      extra: [],
    });
  });

  it("the MRR tables do not depend on DuckDB's thread count", async () => {
    const acct = simulate({ customers: 120, seed: 7 });
    const { options } = await setup(acct, acct.end);
    await syncStripe(options);
    const q =
      "SELECT line, starts_at::VARCHAR AS s, ends_at::VARCHAR AS e, mrr::VARCHAR AS m FROM mrr_segments ORDER BY line";
    const base = JSON.stringify(await read(options, q, 1));
    const seen = new Set<string>([base]);
    for (let i = 0; i < 12; i++) seen.add(JSON.stringify(await read(options, q, 8)));
    expect(seen.size).toBe(1);
    const daily =
      "SELECT day::VARCHAR AS d, customer, currency, product, mrr::VARCHAR AS m, mrr_converted::VARCHAR AS c FROM mrr_daily ORDER BY ALL";
    const dbase = JSON.stringify(await read(options, daily, 1));
    const dseen = new Set<string>([dbase]);
    for (let i = 0; i < 6; i++) dseen.add(JSON.stringify(await read(options, daily, 8)));
    expect(dseen.size).toBe(1);
  });
});

describe("key handling", () => {
  const keys = [
    ["sk", "live", "51HmFixtureSecretKeyAbc9"].join("_"),
    ["rk", "live", "51HmFixtureRestrKeyXyz7"].join("_"),
    ["sk", "test", "51HmFixtureSecretKeyQrs1"].join("_"),
    ["rk", "test", "51HmFixtureRestrKeyTuv2"].join("_"),
  ];
  for (const key of keys) {
    it(`never shows ${key.slice(0, 8)} keys in errors or files`, async () => {
      const acct = simulate({ customers: 10, seed: 3 });
      const bodies = [
        { status: 401, body: { error: { message: `Invalid API Key provided: ${key}` } } },
        {
          status: 403,
          body: { error: { message: `The provided key '${key}' lacks rak_charge_read` } },
        },
        { status: 500, body: `<html>${"x".repeat(170)}${key}</html>` },
        { status: 502, body: `${"y".repeat(140)} echo: authorization=Bearer%20${key}` },
        { status: 400, body: { error: { message: `bad request with Bearer ${key}` } } },
        {
          status: 404,
          body: { error: { message: `No such customer for key ${key.toUpperCase()} ${key}` } },
        },
      ];
      for (const fault of bodies) {
        const s = await setup(acct, acct.end, 0, key);
        s.fake.fault = () => fault;
        const e = (await syncStripe(s.options).catch((x: unknown) => x)) as Error;
        expect(e).toBeInstanceOf(DatabaseError);
        expect.soft(e.message, String(fault.status)).not.toContain(key);
        expect
          .soft(e.message, `${fault.status}: ${e.message.replace(/y{20,}|x{20,}/g, "…")}`)
          .not.toContain(key.slice(8, 20));
        for (const f of await readdir(s.state, { recursive: true })) {
          expect(f).not.toContain(key.slice(8));
          const bytes = await readFile(path.join(s.state, f)).catch(() => Buffer.alloc(0));
          expect(bytes.includes(Buffer.from(key.slice(8)))).toBe(false);
        }
      }
    });
  }

  it("does not send a live key in cleartext to a host that is not Stripe", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(String(req.headers.authorization));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [], has_more: false }));
    });
    await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
    closers.push(() => new Promise((r) => server.close(() => r())));
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((i) => i?.family === "IPv4" && !i.internal)?.address;
    expect(lan).toBeDefined();
    const port = (server.address() as AddressInfo).port;
    const state = await mkdtemp(path.join(tmpdir(), "hatchmark-stripe-sync-"));
    roots.push(state);
    const key = ["rk", "live", "51HmFixtureRestrKeyXyz7"].join("_");
    const result = await syncStripe({
      name: "billing",
      source: { type: "stripe", env: "STRIPE_KEY", host: `http://${lan}:${port}` },
      key,
      env: {},
      state,
      rate: 10_000,
      sleep: async () => {},
    }).then(
      () => "synced",
      (e: unknown) => (e as Error).message,
    );
    expect(
      seen.filter((a) => a.includes(key)),
      `result: ${result}, host http://<lan>:${port}`,
    ).toEqual([]);
  });
});
