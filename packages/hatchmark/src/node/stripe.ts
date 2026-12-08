import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type { DatabaseSource } from "../spec/index.js";
import { authority, type Reply, sendThrough } from "./credentials.js";
import { DatabaseError } from "./database.js";
import { type EgressGuard, startEgressGuard } from "./egress.js";
import { caBundle, networkSettings, proxyProblem } from "./network.js";
import { STRIPE_KINDS, type StripeKind, stripeViews } from "./stripe-model.js";

export type StripeSource = Extract<DatabaseSource, { type: "stripe" }>;

export const STRIPE_HOST = "https://api.stripe.com";

/** The Stripe API version every request names, so objects keep the shape the model reads. */
export const STRIPE_API_VERSION = "2026-11-18.endive";

/** The table that holds a Stripe source's rows while one command reads it. */
export const STRIPE_TABLE = "hm_stripe";

export const STRIPE_DIR = "stripe";

const FORMAT = "2";

const REQUEST_TIMEOUT_MS = 60_000;

const PAGE = 100;

/** Stripe keeps events for 30 days; a mirror whose cursor is older syncs again in full. */
const EVENT_DAYS = 29;

const OVERLAP_S = 300;

const LOCK_WAIT_MS = 120_000;

const RATE_LIMIT_ATTEMPTS = 7;

const FAILURE_ATTEMPTS = 4;

const MAX_WAIT_S = 30;

const MAX_RETRY_AFTER_S = 300;

const PATHS: Record<StripeKind, string> = {
  customer: "/v1/customers",
  product: "/v1/products",
  price: "/v1/prices",
  subscription: "/v1/subscriptions",
  invoice: "/v1/invoices",
  invoiceitem: "/v1/invoiceitems",
  charge: "/v1/charges",
  refund: "/v1/refunds",
  balance_transaction: "/v1/balance_transactions",
};

/** Stripe lists only active prices unless asked for archived ones, so prices list in two parts. */
const LISTS: Record<string, { kind: StripeKind; params?: Record<string, string> }> = {
  ...Object.fromEntries(STRIPE_KINDS.map((kind) => [kind, { kind }])),
  subscription: { kind: "subscription", params: { status: "all" } },
  price: { kind: "price", params: { active: "true" } },
  price_archived: { kind: "price", params: { active: "false" } },
};

const PERMISSIONS: Record<StripeKind, string> = {
  customer: "Customers",
  product: "Products",
  price: "Prices",
  subscription: "Subscriptions",
  invoice: "Invoices",
  invoiceitem: "Invoices",
  charge: "Charges",
  refund: "Charges",
  balance_transaction: "Balance transaction sources",
};

const EVENT_GROUPS = ["customer", "product", "price", "invoice", "invoiceitem", "charge", "refund"];

const RETRIEVABLE: Partial<Record<string, StripeKind>> = {
  customer: "customer",
  product: "product",
  price: "price",
  subscription: "subscription",
  invoice: "invoice",
  invoiceitem: "invoiceitem",
  charge: "charge",
  refund: "refund",
};

type Json = Record<string, unknown>;

type Env = Readonly<Record<string, string | undefined>>;

/** The Stripe API origin a source reads from, without a trailing slash. */
export const stripeOrigin = (source: StripeSource) =>
  new URL(source.host ?? STRIPE_HOST).href.replace(/\/+$/, "");

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const STRIPE_KEY = /(sk|rk|pk)_(live|test)_[A-Za-z0-9]+/gi;

/** text with the key, and anything shaped like a Stripe key, replaced by "***". */
export function redactStripe(text: string, key: string | undefined): string {
  const out = key !== undefined && key.length >= 4 ? text.split(key).join("***") : text;
  return out.replace(STRIPE_KEY, "***");
}

/** The mirror file of a key at an origin: a hash names it, so the key itself is never written. */
export function mirrorFile(state: string, source: StripeSource, key: string): string {
  const id = createHash("sha256")
    .update(`hatchmark-stripe\n${stripeOrigin(source)}\n${key}`)
    .digest("hex")
    .slice(0, 24);
  return path.join(state, STRIPE_DIR, `${id}.duckdb`);
}

export interface StripeSyncOptions {
  name: string;
  source: StripeSource;
  key: string;
  env: Env;
  state: string;
  /** Waits between retries; tests pass one that does not sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Unix seconds now. */
  now?: () => number;
  /** Requests per second, shared by the whole sync. */
  rate?: number;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function checkKey(name: string, source: StripeSource, key: string): void {
  if (/[^\x21-\x7e]/.test(key)) {
    throw new DatabaseError(
      "HM2041",
      `the API key in ${source.env} for database source "${name}" holds spaces, line breaks or other characters a Stripe key never has`,
      `set ${source.env} to the key alone, as the Stripe dashboard shows it`,
    );
  }
  const origin = new URL(stripeOrigin(source));
  if (origin.protocol === "http:" && !LOOPBACK.has(origin.hostname)) {
    throw new DatabaseError(
      "HM2041",
      `host ${origin.origin} for database source "${name}" uses plain http, which would send the key unencrypted`,
      "use https, or http only for a mock server on this machine (localhost or 127.0.0.1)",
    );
  }
  if (/^(sk|rk)_live_/.test(key) && origin.origin !== STRIPE_HOST) {
    throw new DatabaseError(
      "HM2041",
      `the key in ${source.env} for database source "${name}" is a live key, which is sent only to ${STRIPE_HOST}, not to host ${origin.origin}`,
      "remove host to read the live account, or use a test-mode key with another host",
    );
  }
  if (key.startsWith("pk_")) {
    throw new DatabaseError(
      "HM2041",
      `the key in ${source.env} for database source "${name}" is a publishable key, which cannot read Stripe data`,
      "create a restricted key with read access in the Stripe dashboard under Developers, API keys",
    );
  }
}

interface Client {
  get(path: string, params: Record<string, string | string[]>, permission: string): Promise<Json>;
  /** One object, or undefined when Stripe has no such object any more. */
  retrieve(path: string, permission: string): Promise<Json | undefined>;
  /** Unix seconds by Stripe's clock, from the Date header of the latest reply. */
  serverTime(): number | undefined;
  close(): Promise<void>;
}

async function createClient(options: StripeSyncOptions): Promise<Client> {
  const { name, source, key, env } = options;
  const sleep = options.sleep ?? delay;
  const origin = stripeOrigin(source);
  const base = new URL(origin);
  const network = networkSettings(env);
  const tls = base.protocol === "https:";
  const proxy = network.proxies[tls ? "https" : "http"];
  if (
    proxy !== undefined &&
    "problem" in proxy &&
    !proxy.bypass(base.hostname, Number(base.port || (tls ? 443 : 80)))
  ) {
    throw proxyProblem(proxy);
  }
  const ca = tls ? await caBundle(network) : undefined;
  const guard: EgressGuard = await startEgressGuard([authority(base)], network.proxies, {
    blockLinkLocal: true,
  });
  const send = sendThrough(guard, ca);
  const interval = 1000 / (options.rate ?? (key.includes("_live_") ? 20 : 10));
  let next = 0;
  let pausedUntil = 0;
  let serverTime: number | undefined;
  const slot = async () => {
    const now = Date.now();
    const at = Math.max(next, pausedUntil, now);
    next = at + interval;
    if (at > now) await sleep(at - now);
  };
  const detailOf = (reply: Reply) => {
    try {
      const error = (JSON.parse(reply.body) as { error?: { message?: unknown } }).error;
      if (typeof error?.message === "string") return redactStripe(error.message, key);
    } catch {}
    return redactStripe(reply.body, key).slice(0, 200);
  };
  const request = async (url: URL, permission: string): Promise<Reply> => {
    let limited = 0;
    let failed = 0;
    for (;;) {
      await slot();
      let reply: Reply | undefined;
      let failure: unknown;
      try {
        reply = await send({
          url,
          method: "GET",
          headers: {
            authorization: `Bearer ${key}`,
            "stripe-version": STRIPE_API_VERSION,
            accept: "application/json",
            "user-agent": "hatchmark",
          },
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
      } catch (error) {
        failure = error;
      }
      if (reply === undefined || reply.status >= 500) {
        const refused = guard.refused[0];
        if (refused !== undefined) {
          throw new DatabaseError(
            "HM2041",
            `Hatchmark does not send source "${name}"'s API key to ${refused}`,
            "check host, and that this machine can reach it",
          );
        }
        failed++;
        if (failed >= FAILURE_ATTEMPTS) {
          throw new DatabaseError(
            "HM2041",
            reply === undefined
              ? `cannot reach Stripe at ${origin} for source "${name}": ${redactStripe(failure instanceof Error ? failure.message : String(failure), key)}`
              : `Stripe at ${origin} answered ${reply.status} for source "${name}": ${detailOf(reply)}`,
            "run the command again; the sync goes on from where it stopped",
          );
        }
        await sleep(backoff(failed));
        continue;
      }
      if (reply.status === 429) {
        const header = [reply.headers["stripe-should-retry"]].flat()[0];
        limited++;
        if (limited >= RATE_LIMIT_ATTEMPTS || header === "false") {
          throw new DatabaseError(
            "HM2059",
            `Stripe at ${origin} is limiting requests for source "${name}": ${detailOf(reply)}`,
            "run the command again in a minute; the sync goes on from where it stopped. Set max_age so builds reuse the synced data",
          );
        }
        const asked = Number([reply.headers["retry-after"]].flat()[0]);
        if (Number.isFinite(asked) && asked > MAX_RETRY_AFTER_S) {
          throw new DatabaseError(
            "HM2059",
            `Stripe at ${origin} asked source "${name}" to wait ${asked} s: ${detailOf(reply)}`,
            "run the command again after that time; the sync goes on from where it stopped. Set max_age so builds reuse the synced data",
          );
        }
        const wait = Number.isFinite(asked) && asked > 0 ? asked * 1000 : backoff(limited);
        pausedUntil = Math.max(pausedUntil, Date.now() + wait);
        continue;
      }
      if (reply.status === 401) {
        throw new DatabaseError(
          "HM2041",
          `Stripe refused the API key in ${source.env} for source "${name}": ${detailOf(reply)}`,
          "use a restricted key with read access, created in the Stripe dashboard under Developers, API keys",
        );
      }
      if (reply.status === 403) {
        throw new DatabaseError(
          "HM2041",
          `the API key in ${source.env} may not read ${permission} for source "${name}": ${detailOf(reply)}`,
          `give the restricted key Read access to ${permission}; the Stripe guide lists every permission a stripe source needs`,
        );
      }
      const date = Date.parse(String(reply.headers.date ?? ""));
      if (Number.isFinite(date)) serverTime = Math.floor(date / 1000);
      return reply;
    }
  };
  const parse = (reply: Reply, url: URL): Json => {
    let json: unknown;
    try {
      json = JSON.parse(reply.body);
    } catch {}
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      throw new DatabaseError(
        "HM2041",
        `Stripe at ${origin} did not answer ${url.pathname} for source "${name}" with JSON`,
        "check that host is the Stripe API, or a server that answers as it does",
      );
    }
    return json as Json;
  };
  const urlOf = (pathname: string, params: Record<string, string | string[]> = {}) => {
    const url = new URL(pathname, `${origin}/`);
    for (const [k, v] of Object.entries(params)) {
      for (const one of [v].flat()) url.searchParams.append(k, one);
    }
    return url;
  };
  return {
    serverTime: () => serverTime,
    async get(pathname, params, permission) {
      const url = urlOf(pathname, params);
      const reply = await request(url, permission);
      if (reply.status !== 200) {
        throw new DatabaseError(
          "HM2041",
          `Stripe at ${origin} answered ${reply.status} to ${url.pathname} for source "${name}": ${detailOf(reply)}`,
          "check host; the default is https://api.stripe.com",
        );
      }
      return parse(reply, url);
    },
    async retrieve(pathname, permission) {
      const url = urlOf(pathname);
      const reply = await request(url, permission);
      if (reply.status === 404) return undefined;
      if (reply.status !== 200) {
        throw new DatabaseError(
          "HM2041",
          `Stripe at ${origin} answered ${reply.status} to ${url.pathname} for source "${name}": ${detailOf(reply)}`,
          "run the command again; the sync goes on from where it stopped",
        );
      }
      const json = parse(reply, url);
      return json.deleted === true ? undefined : json;
    },
    close: () => guard.close(),
  };
}

function backoff(attempt: number): number {
  return Math.min(MAX_WAIT_S * 1000, 500 * 2 ** (attempt - 1)) * (1 + Math.random() / 2);
}

const objectsOf = (page: Json): Json[] =>
  Array.isArray(page.data)
    ? (page.data.filter((o) => typeof o === "object" && o !== null) as Json[])
    : [];

async function listAll(
  client: Client,
  pathname: string,
  permission: string,
  params: Record<string, string>,
): Promise<Json[]> {
  const out: Json[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await client.get(
      pathname,
      { ...params, limit: String(PAGE), ...(after !== undefined ? { starting_after: after } : {}) },
      permission,
    );
    const data = objectsOf(page);
    out.push(...data);
    const last = data.at(-1)?.id;
    if (page.has_more !== true || typeof last !== "string") return out;
    after = last;
  }
}

async function completed(client: Client, kind: StripeKind, object: Json): Promise<Json> {
  const nested =
    kind === "subscription"
      ? {
          field: "items",
          path: "/v1/subscription_items",
          params: { subscription: String(object.id) },
        }
      : kind === "invoice"
        ? {
            field: "lines",
            path: `/v1/invoices/${encodeURIComponent(String(object.id))}/lines`,
            params: {},
          }
        : undefined;
  if (nested === undefined) return object;
  const list = object[nested.field] as Json | undefined;
  if (list !== undefined && list !== null && list.has_more !== true && Array.isArray(list.data)) {
    return object;
  }
  const data = await listAll(client, nested.path, PERMISSIONS[kind], nested.params);
  return { ...object, [nested.field]: { object: "list", data, has_more: false } };
}

async function openMirror(file: string, sleep: (ms: number) => Promise<void>) {
  await mkdir(path.dirname(file), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      return await DuckDBInstance.create(file);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!/lock/i.test(text) || Date.now() - started > LOCK_WAIT_MS) {
        throw new DatabaseError(
          "HM2041",
          /lock/i.test(text)
            ? `another Hatchmark command is syncing the same Stripe account and did not finish within ${LOCK_WAIT_MS / 1000} s`
            : `cannot open the local Stripe copy ${path.basename(file)}: ${text}`,
          /lock/i.test(text)
            ? "run the command again when the other one ends"
            : `delete ${path.dirname(file)} to sync again from scratch`,
        );
      }
      await sleep(500);
    }
  }
}

const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;

async function meta(connection: DuckDBConnection): Promise<Map<string, string>> {
  const rows = (await connection.runAndReadAll("SELECT key, value FROM hm_meta")).getRows();
  return new Map(rows.map((r) => [String(r[0]), String(r[1])]));
}

async function setMeta(connection: DuckDBConnection, values: Record<string, string | number>) {
  for (const [k, v] of Object.entries(values)) {
    await connection.run(
      `INSERT OR REPLACE INTO hm_meta VALUES (${sqlText(k)}, ${sqlText(String(v))})`,
    );
  }
}

async function upsert(
  connection: DuckDBConnection,
  kind: StripeKind,
  objects: readonly Json[],
  generation: number,
) {
  if (objects.length === 0) return;
  const appender = await connection.createAppender("hm_incoming");
  for (const o of objects) {
    appender.appendVarchar(kind);
    appender.appendVarchar(String(o.id));
    const created =
      typeof o.created === "number" ? o.created : typeof o.date === "number" ? o.date : 0;
    appender.appendBigInt(BigInt(Math.trunc(created)));
    appender.appendVarchar(JSON.stringify(o));
    appender.appendBigInt(BigInt(generation));
    appender.endRow();
  }
  appender.closeSync();
  await connection.run(
    "INSERT OR REPLACE INTO hm_objects SELECT * FROM hm_incoming QUALIFY row_number() OVER (PARTITION BY kind, id) = 1",
  );
  await connection.run("DELETE FROM hm_incoming");
}

async function transaction<T>(connection: DuckDBConnection, work: () => Promise<T>): Promise<T> {
  await connection.run("BEGIN TRANSACTION");
  try {
    const out = await work();
    await connection.run("COMMIT");
    return out;
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function pool<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>) {
  let i = 0;
  let failed = false;
  const lanes = Array.from({ length: Math.min(width, items.length) }, async () => {
    while (i < items.length && !failed) {
      const item = items[i++] as T;
      try {
        await work(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  const settled = await Promise.allSettled(lanes);
  const rejected = settled.find((r) => r.status === "rejected");
  if (rejected !== undefined) throw rejected.reason;
}

async function backfill(
  connection: DuckDBConnection,
  client: Client,
  name: string,
  generation: number,
  lte: number | undefined,
  exclusive: <T>(work: () => Promise<T>) => Promise<T>,
) {
  const list = LISTS[name];
  if (list === undefined) return;
  const kind = list.kind;
  let after: string | undefined;
  for (;;) {
    const page = await client.get(
      PATHS[kind],
      {
        ...(list.params ?? {}),
        limit: String(PAGE),
        ...(after !== undefined
          ? { starting_after: after }
          : lte !== undefined
            ? { "created[lte]": String(lte) }
            : {}),
      },
      PERMISSIONS[kind],
    );
    const data = objectsOf(page);
    const full: Json[] = [];
    for (const o of data) full.push(await completed(client, kind, o));
    const oldest = data.reduce<number | undefined>((min, o) => {
      const c =
        typeof o.created === "number" ? o.created : typeof o.date === "number" ? o.date : undefined;
      return c === undefined ? min : min === undefined ? c : Math.min(min, c);
    }, undefined);
    const more = page.has_more === true && data.length > 0;
    await exclusive(() =>
      transaction(connection, async () => {
        await upsert(connection, kind, full, generation);
        if (more) {
          await connection.run(
            `UPDATE hm_progress SET created_lte = ${oldest ?? "created_lte"} WHERE kind = ${sqlText(name)}`,
          );
        } else {
          await connection.run(`UPDATE hm_progress SET done = true WHERE kind = ${sqlText(name)}`);
        }
      }),
    );
    if (!more) return;
    after = String(data.at(-1)?.id);
  }
}

/**
 * Brings the mirror of a source's Stripe account up to date and returns its file. The first sync
 * lists every object; later ones read the events since the last sync and fetch each object they
 * name again. A sync that stops part way keeps what it stored, and the next one goes on from there.
 */
export async function syncStripe(options: StripeSyncOptions): Promise<string> {
  const { name, source, key, state } = options;
  checkKey(name, source, key);
  const sleep = options.sleep ?? delay;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const file = mirrorFile(state, source, key);
  const instance = await openMirror(file, sleep);
  const connection = await instance.connect();
  let client: Client | undefined;
  try {
    await connection.run("SET TimeZone = 'UTC'");
    await connection.run(
      "CREATE TABLE IF NOT EXISTS hm_objects (kind VARCHAR, id VARCHAR, created BIGINT, body VARCHAR, seen BIGINT, PRIMARY KEY (kind, id))",
    );
    await connection.run(
      "CREATE TABLE IF NOT EXISTS hm_progress (kind VARCHAR PRIMARY KEY, done BOOLEAN, created_lte BIGINT)",
    );
    await connection.run(
      "CREATE TABLE IF NOT EXISTS hm_meta (key VARCHAR PRIMARY KEY, value VARCHAR)",
    );
    await connection.run(
      "CREATE TEMP TABLE hm_incoming (kind VARCHAR, id VARCHAR, created BIGINT, body VARCHAR, seen BIGINT)",
    );
    const known = await meta(connection);
    client = await createClient(options);
    const stripeNow = async (connected: Client) => {
      await connected.get("/v1/events", { limit: "1" }, "Events");
      return {
        stripe: connected.serverTime() ?? now(),
        safe: Math.min(now(), connected.serverTime() ?? now()),
      };
    };
    const clock = await stripeNow(client);
    const started = clock.stripe;
    const eventsFrom = Number(known.get("events_from") ?? Number.NaN);
    const stale =
      known.get("format") !== FORMAT ||
      known.get("api_version") !== STRIPE_API_VERSION ||
      !Number.isFinite(eventsFrom) ||
      started - eventsFrom > EVENT_DAYS * 86_400;
    let generation = Number(known.get("generation") ?? 0);
    if (stale) {
      const begun = clock.safe;
      generation++;
      await transaction(connection, async () => {
        await connection.run("DELETE FROM hm_progress");
        for (const list of Object.keys(LISTS)) {
          await connection.run(`INSERT INTO hm_progress VALUES (${sqlText(list)}, false, NULL)`);
        }
        await setMeta(connection, {
          format: FORMAT,
          api_version: STRIPE_API_VERSION,
          generation,
          events_from: begun - OVERLAP_S,
          balance_from: begun - OVERLAP_S,
        });
      });
    }
    const pending = (
      await connection.runAndReadAll("SELECT kind, created_lte FROM hm_progress WHERE NOT done")
    )
      .getRows()
      .map((r) => ({
        list: String(r[0]),
        lte: r[1] === null ? undefined : Number(r[1]),
      }));
    const shared = client;
    let chain: Promise<unknown> = Promise.resolve();
    const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
      const run = chain.then(work);
      chain = run.catch(() => undefined);
      return run;
    };
    await pool(pending, 3, ({ list, lte }) =>
      backfill(connection, shared, list, generation, lte, exclusive),
    );
    await connection.run(`DELETE FROM hm_objects WHERE seen < ${generation}`);
    const cursor = Number((await meta(connection)).get("events_from"));
    const balanceFrom = Number((await meta(connection)).get("balance_from"));
    const listedAt = await stripeNow(shared);
    const listed = listedAt.safe;
    const touched = new Map<string, { kind: StripeKind; id: string }>();
    for (const group of EVENT_GROUPS) {
      const events = await listAll(shared, "/v1/events", "Events", {
        type: `${group}.*`,
        "created[gte]": String(cursor),
      });
      for (const event of events) {
        const object = (event.data as Json | undefined)?.object as Json | undefined;
        if (object === undefined) continue;
        const type = String(object.object);
        const kind = RETRIEVABLE[type];
        if (kind !== undefined && typeof object.id === "string") {
          touched.set(`${kind}:${object.id}`, { kind, id: object.id });
        } else if (type === "dispute" && typeof object.charge === "string") {
          touched.set(`charge:${object.charge}`, { kind: "charge", id: object.charge });
        } else if (type === "discount" && typeof object.subscription === "string") {
          touched.set(`subscription:${object.subscription}`, {
            kind: "subscription",
            id: object.subscription,
          });
        }
      }
    }
    const fetched: { kind: StripeKind; id: string; object: Json | undefined }[] = [];
    await pool([...touched.values()], 4, async ({ kind, id }) => {
      const found = await shared.retrieve(
        `${PATHS[kind]}/${encodeURIComponent(id)}`,
        PERMISSIONS[kind],
      );
      fetched.push({
        kind,
        id,
        object: found === undefined ? undefined : await completed(shared, kind, found),
      });
    });
    const balances = await listAll(
      shared,
      PATHS.balance_transaction,
      PERMISSIONS.balance_transaction,
      {
        "created[gte]": String(balanceFrom),
      },
    );
    await transaction(connection, async () => {
      for (const kind of STRIPE_KINDS) {
        const objects = fetched.filter((f) => f.kind === kind && f.object !== undefined);
        await upsert(
          connection,
          kind,
          objects.map((f) => f.object as Json),
          generation,
        );
      }
      for (const gone of fetched.filter((f) => f.object === undefined)) {
        await connection.run(
          `DELETE FROM hm_objects WHERE kind = ${sqlText(gone.kind)} AND id = ${sqlText(gone.id)}`,
        );
      }
      await upsert(connection, "balance_transaction", balances, generation);
      await setMeta(connection, {
        events_from: listed - OVERLAP_S,
        balance_from: listed - OVERLAP_S,
        synced_at: listedAt.stripe,
      });
    });
    const missing = (await connection.runAndReadAll(MISSING_PRICES))
      .getRows()
      .map((r) => String(r[0]));
    const hydrated: Json[] = [];
    await pool(missing, 4, async (id) => {
      const found = await shared.retrieve(
        `${PATHS.price}/${encodeURIComponent(id)}`,
        PERMISSIONS.price,
      );
      if (found !== undefined) hydrated.push(found);
    });
    await upsert(connection, "price", hydrated, generation);
    await connection.run("CHECKPOINT");
    return file;
  } finally {
    await client?.close();
    connection.closeSync();
    instance.closeSync();
  }
}

const MISSING_PRICES = `SELECT DISTINCT price FROM (
  SELECT json_extract_string(l.value, '$.pricing.price_details.price') AS price
  FROM hm_objects AS o, json_each(o.body, '$.lines.data') AS l WHERE o.kind = 'invoice'
  UNION ALL
  SELECT json_extract_string(i.value, '$.price.id')
  FROM hm_objects AS o, json_each(o.body, '$.items.data') AS i WHERE o.kind = 'subscription'
  UNION ALL
  SELECT json_extract_string(body, '$.pricing.price_details.price') FROM hm_objects WHERE kind = 'invoiceitem'
)
WHERE price IS NOT NULL AND price NOT IN (SELECT id FROM hm_objects WHERE kind = 'price')
ORDER BY price`;

const syncing = new Map<string, { at: number; done: Promise<string> }>();

async function sharedSync(options: StripeSyncOptions): Promise<string> {
  const file = mirrorFile(options.state, options.source, options.key);
  const running = syncing.get(file);
  if (running !== undefined && Date.now() - running.at < 60_000) return running.done;
  const done = syncStripe(options);
  syncing.set(file, { at: Date.now(), done });
  done.catch(() => syncing.delete(file));
  return done;
}

/**
 * Fills STRIPE_TABLE in connection with the source's table or query, read from its mirror. With
 * rows, the mirror is synced first; without, the newest mirror is read as it is, or an empty one
 * when there is none, so the columns are known without contacting Stripe.
 */
export async function loadStripe(
  connection: DuckDBConnection,
  options: StripeSyncOptions & { rows: boolean; statement: string | undefined; writable?: string },
): Promise<void> {
  const { name, source, key, state, rows } = options;
  checkKey(name, source, key);
  let file: string | undefined = mirrorFile(state, source, key);
  if (rows) file = await sharedSync(options);
  else if (
    !(await stat(file).then(
      () => true,
      () => false,
    ))
  )
    file = undefined;
  let objects = "hm_none";
  let syncedAt = "current_timestamp";
  if (file !== undefined) {
    await connection.run(`ATTACH ${sqlText(file)} AS hm_mirror (READ_ONLY)`);
    objects = "hm_mirror.hm_objects";
    syncedAt =
      "coalesce((SELECT to_timestamp(CAST(value AS BIGINT)) FROM hm_mirror.hm_meta WHERE key = 'synced_at'), current_timestamp)";
  } else {
    await connection.run(
      "CREATE TEMP TABLE hm_none (kind VARCHAR, id VARCHAR, created BIGINT, body VARCHAR, seen BIGINT)",
    );
  }
  for (const statement of stripeViews(objects, syncedAt)) await connection.run(statement);
  if (options.writable !== undefined) {
    await connection.run(`SET allowed_paths = [${sqlText(options.writable)}]`);
  }
  await connection.run("SET autoinstall_known_extensions = false");
  await connection.run("SET autoload_known_extensions = false");
  await connection.run("SET allow_community_extensions = false");
  await connection.run("SET enable_external_access = false");
  await connection.run("SET lock_configuration = true");
  const select =
    options.statement !== undefined
      ? `SELECT * FROM (\n${options.statement}\n)`
      : `SELECT * FROM ${source.table}`;
  try {
    await connection.run(`CREATE TEMP TABLE ${STRIPE_TABLE} AS ${select}`);
  } catch (error) {
    throw new DatabaseError(
      "HM2051",
      `the query of database source "${name}" fails on the synced Stripe tables: ${error instanceof Error ? error.message : String(error)}`,
      "it runs in DuckDB over the tables listed in the Stripe section of the sources reference; run it with hatchmark query to fix it",
    );
  }
}
