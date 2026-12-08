import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { DatabaseError } from "../../src/node/database.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadStripe, STRIPE_API_VERSION, syncStripe } from "../../src/node/stripe.js";
import { type DatabaseSource, loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import {
  type Account,
  CURRENCIES,
  objectsAt,
  serveAccount,
  simulate,
  truthAt,
} from "./stripe-sim.js";

vi.setConfig({ testTimeout: 120_000 });

type StripeSource = Extract<DatabaseSource, { type: "stripe" }>;

const KEY = "rk_test_hmFixtureKey0123456";
const DAY = 86_400;

const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.splice(0)) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const accounts = new Map<string, Account>();
function account(customers = 120, seed = 7): Account {
  const key = `${customers}:${seed}`;
  let found = accounts.get(key);
  if (found === undefined) {
    found = simulate({ customers, seed });
    accounts.set(key, found);
  }
  return found;
}

async function setup(acct: Account, at = acct.end, embed?: number) {
  const fake = await serveAccount(acct, at, embed);
  closers.push(fake.close);
  const state = await mkdtemp(path.join(tmpdir(), "hatchmark-stripe-"));
  roots.push(state);
  const source: StripeSource = { type: "stripe", env: "STRIPE_KEY", host: fake.origin };
  const sleeps: number[] = [];
  const options = {
    name: "billing",
    source,
    key: KEY,
    env: {},
    state,
    rate: 10_000,
    now: () => fake.at,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  };
  return { fake, state, source, options, sleeps };
}

type Options = Awaited<ReturnType<typeof setup>>["options"];

async function read(options: Options, sql: string): Promise<Record<string, unknown>[]> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run("SET TimeZone = 'UTC'");
    await loadStripe(connection, { ...options, rows: false, statement: sql });
    const reader = await connection.runAndReadAll("SELECT * FROM hm_stripe");
    return reader.getRowObjectsJS() as Record<string, unknown>[];
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

const num = (v: unknown) => Number(v);

async function mrrAt(options: Options, t: number): Promise<Map<string, number>> {
  const rows = await read(
    options,
    `SELECT customer, currency, sum(mrr) AS mrr FROM mrr_segments
     WHERE starts_at <= to_timestamp(${t}) AND (ends_at IS NULL OR to_timestamp(${t}) < ends_at) GROUP BY ALL`,
  );
  return new Map(rows.map((r) => [`${r.customer}|${r.currency}`, num(r.mrr)]));
}

describe("stripe MRR against the simulation", () => {
  it("matches the plan state of every customer at instants across the account's life", async () => {
    const acct = account();
    const { options } = await setup(acct);
    await syncStripe(options);
    let compared = 0;
    const off: string[] = [];
    const instants: number[] = [];
    for (let t = acct.start + 3 * DAY; t < acct.end; t += 5 * DAY + 3_607) instants.push(t);
    instants.push(acct.end - 1);
    for (const t of instants) {
      const truth = truthAt(acct, t);
      const model = await mrrAt(options, t);
      for (const key of new Set([...truth.keys(), ...model.keys()])) {
        compared++;
        const gap = Math.abs((truth.get(key) ?? 0) - (model.get(key) ?? 0));
        if (gap > 1e-6) off.push(key);
        expect(gap, `${key} at ${new Date(t * 1000).toISOString()}`).toBeLessThanOrEqual(
          key.endsWith("|jpy") ? 1 : 0.1,
        );
      }
    }
    expect(compared).toBeGreaterThan(1000);
    expect(off.length / compared).toBeLessThan(0.03);
  });

  it("snapshots every customer's MRR at the end of each UTC day", async () => {
    const acct = account();
    const { options } = await setup(acct);
    await syncStripe(options);
    const rows = await read(
      options,
      "SELECT epoch(CAST(day AS TIMESTAMPTZ))::BIGINT AS day, customer, currency, sum(mrr) AS mrr FROM mrr_daily GROUP BY ALL",
    );
    const daily = new Map<number, Map<string, number>>();
    for (const r of rows) {
      const day = num(r.day);
      if (!daily.has(day)) daily.set(day, new Map());
      daily.get(day)?.set(`${r.customer}|${r.currency}`, num(r.mrr));
    }
    const first = Math.min(...daily.keys());
    const last = Math.max(...daily.keys());
    expect(last).toBe(Math.floor(acct.end / DAY) * DAY);
    let checked = 0;
    for (let day = first; day < acct.end - DAY; day += 13 * DAY) {
      const truth = truthAt(acct, day + DAY - 1);
      const model = daily.get(day) ?? new Map<string, number>();
      for (const key of new Set([...truth.keys(), ...model.keys()])) {
        if (Math.abs(truth.get(key) ?? 0) < 1e-9 && !model.has(key)) continue;
        checked++;
        expect(
          Math.abs((truth.get(key) ?? 0) - (model.get(key) ?? 0)),
          `${key} ${day}`,
        ).toBeLessThanOrEqual(key.endsWith("|jpy") ? 1 : 0.1);
      }
    }
    expect(checked).toBeGreaterThan(500);
    const converted = await read(
      options,
      "SELECT epoch(CAST(day AS TIMESTAMPTZ))::BIGINT AS day, any_value(converted_currency) AS currency, sum(mrr_converted) AS mrr FROM mrr_daily GROUP BY day ORDER BY day",
    );
    expect(new Set(converted.map((r) => r.currency))).toEqual(new Set(["usd"]));
    const completed = converted.filter((r) => num(r.day) + DAY <= acct.end);
    for (const row of completed.filter((_, i) => i % 17 === 0)) {
      let want = 0;
      for (const [key, rate] of truthAt(acct, num(row.day) + DAY - 1)) {
        want += rate * (CURRENCIES[key.split("|")[1] ?? "usd"]?.usd ?? Number.NaN);
      }
      expect(Math.abs(num(row.mrr) - want), String(row.day)).toBeLessThan(0.5);
    }
  });

  it("classifies new, churned and reactivated customers as the plan state does", async () => {
    const acct = account();
    const { options } = await setup(acct);
    await syncStripe(options);
    const oracle = new Map<string, { kind: string; amount: number }>();
    const byCustomer = new Map<string, typeof acct.truth>();
    for (const span of acct.truth) {
      const key = `${span.customer}|${span.currency}`;
      byCustomer.set(key, [...(byCustomer.get(key) ?? []), span]);
    }
    for (const [key, spans] of byCustomer) {
      const points = [...new Set(spans.flatMap((s) => [s.from, s.to]))]
        .filter((t) => t < acct.end)
        .sort((a, b) => a - b);
      let level = 0;
      let paid = false;
      for (const t of points) {
        const next = spans
          .filter((s) => s.from <= t && t < s.to)
          .reduce((sum, s) => sum + s.rate, 0);
        const delta = next - level;
        if (Math.abs(delta) > 1e-6) {
          const kind =
            level <= 1e-9 && next > 1e-9
              ? paid
                ? "reactivation"
                : "new"
              : level > 1e-9 && next <= 1e-9
                ? "churn"
                : delta > 0
                  ? "expansion"
                  : "contraction";
          if (kind === "new" || kind === "churn" || kind === "reactivation") {
            oracle.set(`${key}|${t}|${kind}`, { kind, amount: delta });
          }
        }
        if (next > 1e-9) paid = true;
        level = next;
      }
    }
    const rows = await read(
      options,
      `SELECT customer, currency, epoch(moved_at)::BIGINT AS t, kind, amount FROM mrr_movements
       WHERE kind IN ('new', 'churn', 'reactivation') AND moved_at < to_timestamp(${acct.end})`,
    );
    const model = new Map(
      rows.map((r) => [`${r.customer}|${r.currency}|${r.t}|${r.kind}`, num(r.amount)]),
    );
    expect([...model.keys()].sort()).toEqual([...oracle.keys()].sort());
    for (const [key, { amount }] of oracle) {
      expect(Math.abs((model.get(key) ?? 0) - amount), key).toBeLessThanOrEqual(
        key.includes("|jpy|") ? 1 : 0.1,
      );
    }
    expect([...oracle.values()].filter((m) => m.kind === "reactivation").length).toBeGreaterThan(0);
    expect([...oracle.values()].filter((m) => m.kind === "churn").length).toBeGreaterThan(5);
  });

  it("adds movements up to each customer's MRR at any instant", async () => {
    const acct = account();
    const { options } = await setup(acct);
    await syncStripe(options);
    const t = acct.end - 1;
    const rows = await read(
      options,
      `WITH m AS (SELECT customer, currency, sum(amount) AS moved FROM mrr_movements
         WHERE moved_at <= to_timestamp(${t}) GROUP BY ALL),
       s AS (SELECT customer, currency, sum(mrr) AS mrr FROM mrr_segments
         WHERE starts_at <= to_timestamp(${t}) AND (ends_at IS NULL OR to_timestamp(${t}) < ends_at) GROUP BY ALL)
       SELECT coalesce(m.customer, s.customer) AS customer, coalesce(m.moved, 0) AS moved, coalesce(s.mrr, 0) AS mrr
       FROM m FULL JOIN s ON m.customer = s.customer AND m.currency = s.currency`,
    );
    expect(rows.length).toBeGreaterThan(50);
    for (const row of rows)
      expect(num(row.moved), String(row.customer)).toBeCloseTo(num(row.mrr), 5);
  });

  it("reads net revenue in the settlement currency as the account's ledger records it", async () => {
    const acct = account();
    const { options } = await setup(acct);
    await syncStripe(options);
    const [row] = await read(
      options,
      `SELECT sum(amount) FILTER (WHERE reporting_category = 'charge') AS gross,
         sum(amount) FILTER (WHERE reporting_category = 'refund') AS refunded,
         sum(amount) FILTER (WHERE reporting_category IN ('charge', 'refund')) AS net
       FROM balance_transactions`,
    );
    const cents = (category?: string) =>
      acct.ledger
        .filter((l) => category === undefined || l.category === category)
        .reduce((s, l) => s + l.amount, 0);
    expect(Math.round(num(row?.gross) * 100)).toBe(cents("charge"));
    expect(Math.round(num(row?.refunded) * 100)).toBe(cents("refund"));
    expect(Math.round(num(row?.net) * 100)).toBe(cents());
    expect(cents("refund")).toBeLessThan(0);
  });
});

const mirrorRows = async (options: Options) =>
  (await read(options, "SELECT kind, id, body FROM hm_mirror.hm_objects ORDER BY kind, id")).map(
    (r) => `${r.kind} ${r.id} ${r.body}`,
  );

describe("stripe sync", () => {
  it("brings a mirror up to date from events, deleted objects included, as a full sync would", async () => {
    const acct = account(60, 11);
    const product = objectsAt(acct, "product", acct.end - 20 * DAY).find(
      (p) => p.id === "prod_legacy",
    );
    expect(product).toBeDefined();
    for (const first of [acct.end - 20 * DAY, acct.end - 3 * DAY]) {
      const incremental = await setup(acct, first);
      await syncStripe(incremental.options);
      incremental.fake.at = acct.end;
      const before = incremental.fake.requests.length;
      await syncStripe(incremental.options);
      const listed = incremental.fake.requests
        .slice(before)
        .filter(
          (r) =>
            r.path !== "/v1/events" &&
            r.path.split("/").length === 3 &&
            !r.query.has("created[gte]"),
        );
      expect(listed).toEqual([]);
      const full = await setup(acct);
      await syncStripe(full.options);
      expect(await mirrorRows(incremental.options)).toEqual(await mirrorRows(full.options));
      expect(
        (await mirrorRows(full.options)).some((r) => r.startsWith("product prod_legacy")),
      ).toBe(false);
    }
  });

  it("syncs in full again when the last sync is older than Stripe keeps events, and drops what was deleted", async () => {
    const acct = account(60, 11);
    const old = await setup(acct, acct.end - 60 * DAY);
    await syncStripe(old.options);
    expect((await mirrorRows(old.options)).some((r) => r.startsWith("product prod_legacy"))).toBe(
      true,
    );
    old.fake.at = acct.end;
    const before = old.fake.requests.length;
    await syncStripe(old.options);
    expect(old.fake.requests.slice(before).some((r) => r.path === "/v1/customers")).toBe(true);
    expect((await mirrorRows(old.options)).some((r) => r.startsWith("product prod_legacy"))).toBe(
      false,
    );
    const fresh = await setup(acct, acct.end);
    await syncStripe(fresh.options);
    expect(await mirrorRows(old.options)).toEqual(await mirrorRows(fresh.options));
  });

  it("goes on from where a failed sync stopped, without listing again what it stored", async () => {
    const acct = account(60, 11);
    const reference = await setup(acct);
    await syncStripe(reference.options);
    const total = reference.fake.requests.length;
    const broken = await setup(acct);
    broken.fake.fault = (_request, nth) =>
      nth > 12 ? { status: 503, body: { error: { message: "down" } } } : undefined;
    const failed = await syncStripe(broken.options).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(DatabaseError);
    expect((failed as DatabaseError).code).toBe("HM2041");
    expect((failed as DatabaseError).message).toContain("503");
    const stored = (await mirrorRows(broken.options)).length;
    expect(stored).toBeGreaterThan(0);
    delete broken.fake.fault;
    const before = broken.fake.requests.length;
    await syncStripe(broken.options);
    expect(broken.fake.requests.length - before).toBeLessThan(total);
    expect(await mirrorRows(broken.options)).toEqual(await mirrorRows(reference.options));
  });

  it("pages through subscription items and invoice lines that Stripe cuts short", async () => {
    const acct = account(60, 11);
    const cut = await setup(acct, acct.end, 1);
    await syncStripe(cut.options);
    expect(cut.fake.requests.some((r) => r.path === "/v1/subscription_items")).toBe(true);
    expect(cut.fake.requests.some((r) => r.path.endsWith("/lines"))).toBe(true);
    const whole = await setup(acct);
    await syncStripe(whole.options);
    expect(await mirrorRows(cut.options)).toEqual(await mirrorRows(whole.options));
  });

  it("waits out rate limits as Stripe asks, and stops with HM2059 when they persist", async () => {
    const acct = account(20, 3);
    const limited = await setup(acct);
    limited.fake.fault = (_r, nth) =>
      nth <= 4
        ? {
            status: 429,
            body: { error: { message: "Too many requests" } },
            headers: { "retry-after": "2" },
          }
        : undefined;
    await syncStripe(limited.options);
    expect(limited.sleeps.some((ms) => ms >= 1900)).toBe(true);
    const stuck = await setup(acct);
    stuck.fake.fault = () => ({
      status: 429,
      body: { error: { message: `Too many requests for ${KEY}` } },
    });
    const error = (await syncStripe(stuck.options).catch((e: unknown) => e)) as DatabaseError;
    expect(error.code).toBe("HM2059");
    expect(error.message).not.toContain(KEY);
    expect(stuck.sleeps.length).toBeGreaterThan(3);
    const refused = await setup(acct);
    refused.fake.fault = () => ({
      status: 429,
      body: { error: { message: "no" } },
      headers: { "stripe-should-retry": "false" },
    });
    expect(
      ((await syncStripe(refused.options).catch((e: unknown) => e)) as DatabaseError).code,
    ).toBe("HM2059");
    const asked = refused.fake.requests.map((r) => `${r.path}?${r.query}`);
    expect(new Set(asked).size).toBe(asked.length);
  });

  it("names the permission a restricted key lacks, and never shows the key", async () => {
    const acct = account(20, 3);
    const denied = await setup(acct);
    denied.fake.fault = (r) =>
      r.path.startsWith("/v1/charges")
        ? {
            status: 403,
            body: {
              error: {
                message: `The provided key '${KEY}' does not have the required permissions`,
              },
            },
          }
        : undefined;
    const error = (await syncStripe(denied.options).catch((e: unknown) => e)) as DatabaseError;
    expect(error.code).toBe("HM2041");
    expect(error.message).toContain("Charges");
    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toMatch(/rk_test_[A-Za-z0-9]/);
    const refused = await setup(acct);
    refused.fake.fault = () => ({
      status: 401,
      body: { error: { message: `Invalid API Key provided: ${KEY.slice(0, 12)}********CDEF` } },
    });
    const bad = (await syncStripe(refused.options).catch((e: unknown) => e)) as DatabaseError;
    expect(bad.code).toBe("HM2041");
    expect(bad.message).toContain("STRIPE_KEY");
    expect(bad.message).not.toMatch(/rk_test_[A-Za-z0-9]/);
    const publishable = await setup(acct);
    const pk = (await syncStripe({ ...publishable.options, key: "pk_test_abc123" }).catch(
      (e: unknown) => e,
    )) as DatabaseError;
    expect(pk.code).toBe("HM2041");
    expect(publishable.fake.requests).toEqual([]);
  });

  it("sends the key only as a bearer token with the pinned API version, and writes it nowhere", async () => {
    const acct = account(20, 3);
    const { fake, state, options } = await setup(acct);
    await syncStripe(options);
    expect(fake.requests.length).toBeGreaterThan(10);
    for (const r of fake.requests) {
      expect(r.method).toBe("GET");
      expect(r.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(r.headers["stripe-version"]).toBe(STRIPE_API_VERSION);
      expect(r.query.toString()).not.toContain(KEY);
    }
    const files = await readdir(state, { recursive: true });
    for (const file of files) {
      expect(file).not.toContain(KEY);
      const bytes = await readFile(path.join(state, file)).catch(() => Buffer.alloc(0));
      expect(bytes.includes(Buffer.from(KEY))).toBe(false);
    }
  });
});

async function project(origin: string) {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-stripe-project-"));
  roots.push(root);
  const source = {
    type: "stripe",
    env: "STRIPE_KEY",
    host: origin,
    freshness: { through: "as_of" },
  };
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Billing",
      timezone: "UTC",
      currency: "USD",
      sources: {
        mrr: { ...source, table: "mrr_daily" },
        movements: { ...source, table: "mrr_movements" },
      },
    },
    "metrics/mrr.yaml": {
      label: "MRR",
      type: "aggregate",
      table: "mrr",
      aggregate: "sum",
      column: "mrr",
      time: "day",
      over_time: "last",
      filters: [{ column: "currency", op: "eq", value: "usd" }],
      format: { type: "currency" },
      better: "up",
    },
    "metrics/churned.yaml": {
      label: "Churned customers",
      type: "aggregate",
      table: "movements",
      aggregate: "count",
      time: "moved_at",
      filters: [{ column: "kind", op: "eq", value: "churn" }],
      format: { type: "number" },
      better: "down",
    },
    "dashboards/billing.yaml": {
      title: "Billing",
      period: { asOf: "2026-11-20", range: "all_time", compare: "none" },
      blocks: [
        { type: "kpi", id: "mrr", metric: "mrr" },
        { type: "kpi", id: "churned", metric: "churned" },
      ],
    },
  };
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(body));
  }
  return root;
}

async function cliRun(root: string, args: string[], env: Record<string, string>) {
  let all = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      all += t;
    },
    stderr: (t) => {
      all += t;
    },
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, all };
}

describe("stripe source in a project", () => {
  it("checks without contacting Stripe, and builds KPIs that match the simulation", async () => {
    const acct = account();
    const fake = await serveAccount(acct, Date.UTC(2026, 10, 25) / 1000);
    closers.push(fake.close);
    const root = await project(fake.origin);
    const unset = await cliRun(root, ["check", "--json"], {});
    expect(unset.code, unset.all).toBe(0);
    expect(unset.all).toContain("HM2040");
    expect(fake.requests).toEqual([]);
    const env = { STRIPE_KEY: KEY };
    const checked = await cliRun(root, ["check", "--json"], env);
    expect(checked.code, checked.all).toBe(0);
    expect(fake.requests).toEqual([]);
    const built = await cliRun(root, ["build", "--json"], env);
    expect(built.code, built.all).toBe(0);
    expect(built.all).not.toContain(KEY);
    expect(fake.requests.length).toBeGreaterThan(0);
    const { project: loaded } = await loadProject(nodeProjectHost(root, env));
    const config = loaded?.config.spec;
    if (loaded === undefined || config === undefined) throw new Error("invalid project");
    const databases = createDatabaseStore({ root, env });
    const executor = await createDuckDbExecutor({ root, config, databases });
    try {
      const data = await runDashboard(loaded, "billing", executor);
      const end = Date.UTC(2026, 10, 21) / 1000 - 1;
      let want = 0;
      for (const [key, rate] of truthAt(acct, end)) if (key.endsWith("|usd")) want += rate;
      expect(data.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const kpi = data.data?.blocks.find((b) => b.id === "mrr") as KpiData;
      expect(Math.abs(Number(kpi.value) - want)).toBeLessThan(0.5);
      expect(want).toBeGreaterThan(100);
      const churned = data.data?.blocks.find((b) => b.id === "churned") as KpiData;
      expect(Number(churned.value)).toBeGreaterThan(0);
    } finally {
      await executor.close();
      await databases.close();
    }
  });
});
