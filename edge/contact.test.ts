import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ContactEnv,
  type D1Database,
  handleContact,
  parseContact,
  RATE_LIMIT,
} from "./contact.ts";
import worker from "./worker.ts";

const MIGRATION = ["0001_contacts.sql", "0002_contact_attempts_at.sql"]
  .map((file) => readFileSync(new URL(`./migrations/${file}`, import.meta.url), "utf8"))
  .join("\n");

const VALID = {
  name: "Ada Lovelace",
  email: "ada@example.com",
  company: "Analytical Engines",
  teamSize: "11-50",
  note: "We want weekly revenue pages for the sales team.",
};

interface Row {
  name: string;
  email: string;
  company: string;
  team_size: string;
  note: string;
  created_at: string;
}

let mf: Miniflare;
interface TestDatabase {
  prepare(query: string): { all<T>(): Promise<{ results: T[] }>; run(): Promise<unknown> };
}
let raw: TestDatabase;
let db: D1Database;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(); } };",
    compatibilityDate: "2026-08-01",
    d1Databases: ["CONTACTS"],
  });
  const binding = await mf.getD1Database("CONTACTS");
  raw = binding as unknown as TestDatabase;
  db = binding as unknown as D1Database;
  for (const statement of MIGRATION.split(";").map((part) => part.trim())) {
    if (statement) await raw.prepare(statement).run();
  }
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  await raw.prepare("DELETE FROM contacts").run();
  await raw.prepare("DELETE FROM contact_attempts").run();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://hatchmark.dev/api/contact", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function env(extra: Partial<ContactEnv> = {}): ContactEnv {
  return { CONTACTS: db, ...extra };
}

async function send(request: Request, extra: Partial<ContactEnv> = {}) {
  const pending: Promise<unknown>[] = [];
  const response = await handleContact(request, env(extra), (promise) => pending.push(promise));
  await Promise.all(pending);
  return response;
}

async function rows(): Promise<Row[]> {
  return (await raw.prepare("SELECT * FROM contacts ORDER BY id").all<Row>()).results;
}

describe("parseContact", () => {
  it("trims every field and accepts an empty note", () => {
    expect(parseContact({ ...VALID, name: "  Ada  ", note: undefined })).toEqual({
      ok: true,
      contact: { ...VALID, name: "Ada", note: "" },
    });
  });

  it("reports every invalid field at once", () => {
    const result = parseContact({ name: " ", email: "ada@", company: "", teamSize: "12", note: 4 });
    expect(result).toEqual({
      ok: false,
      errors: {
        name: "Enter your name.",
        email: "Enter a work email, like you@company.com.",
        company: "Enter your company.",
        teamSize: "Choose a team size.",
      },
    });
  });

  it.each([
    "ada",
    "ada@example",
    "ada @example.com",
    "ada@example..com",
    "@example.com",
    `${"a".repeat(250)}@x.io`,
  ])("rejects the email %s", (email) => {
    expect(parseContact({ ...VALID, email }).ok).toBe(false);
  });

  it("rejects fields over their length limits", () => {
    const result = parseContact({
      ...VALID,
      name: "a".repeat(101),
      company: "c".repeat(101),
      note: "n".repeat(2001),
    });
    expect(result.ok ? {} : Object.keys(result.errors)).toEqual(["name", "company", "note"]);
  });

  it("accepts fields exactly at their length limits", () => {
    expect(
      parseContact({
        ...VALID,
        name: "a".repeat(100),
        company: "c".repeat(100),
        note: "n".repeat(2000),
      }).ok,
    ).toBe(true);
  });
});

describe("POST /api/contact", () => {
  it("stores a valid contact without the IP address", async () => {
    const response = await send(post(VALID));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
    const [row, ...rest] = await rows();
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      name: VALID.name,
      email: VALID.email,
      company: VALID.company,
      team_size: VALID.teamSize,
      note: VALID.note,
    });
    expect(Number.isNaN(Date.parse(row?.created_at ?? ""))).toBe(false);
    const attempts = await raw
      .prepare("SELECT ip_key FROM contact_attempts")
      .all<{ ip_key: string }>();
    expect(attempts.results).toHaveLength(1);
    expect(attempts.results[0]?.ip_key).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(attempts.results)).not.toContain("203.0.113.9");
  });

  it("answers 422 with per-field messages and stores nothing", async () => {
    const response = await send(post({ ...VALID, email: "nope", teamSize: "" }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "invalid",
      fields: {
        email: "Enter a work email, like you@company.com.",
        teamSize: "Choose a team size.",
      },
    });
    expect(await rows()).toHaveLength(0);
  });

  it.each([
    ["a GET", new Request("https://hatchmark.dev/api/contact"), 405],
    ["form data", post("name=Ada", { "Content-Type": "application/x-www-form-urlencoded" }), 415],
    ["broken JSON", post("{"), 400],
    ["a JSON array", post([VALID]), 400],
    ["a body over 16 KB", post({ ...VALID, note: "n".repeat(17 * 1024) }), 413],
    [
      "a media type that only starts with application/json",
      post(VALID, { "Content-Type": "application/jsonx" }),
      415,
    ],
    [
      "JSON under a vendor media type",
      post(VALID, { "Content-Type": "application/json-patch+json" }),
      415,
    ],
  ])("rejects %s", async (_, request, status) => {
    const response = await send(request);
    expect(response.status).toBe(status);
    expect(await rows()).toHaveLength(0);
  });

  it("accepts application/json in any case and with parameters", async () => {
    const response = await send(
      post(VALID, { "Content-Type": " Application/JSON ; charset=utf-8" }),
    );
    expect(response.status).toBe(201);
  });

  it("rejects a declared length over 16 KB without reading the body", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const request = new Request("https://hatchmark.dev/api/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(1024 * 1024) },
      body,
      duplex: "half",
    } as RequestInit);
    expect((await send(request)).status).toBe(413);
    expect(pulls).toBeLessThanOrEqual(1);
  });

  it("stops reading an undeclared stream once it passes 16 KB", async () => {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(1024).fill(32));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request("https://hatchmark.dev/api/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    expect((await send(request)).status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(24);
  });

  it("answers a generic 503 when the database fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: D1Database = {
      prepare: () => ({ bind: () => ({}) as never }),
      batch: async () => {
        throw new Error("D1_ERROR: ada@example.com");
      },
    };
    const response = await handleContact(post(VALID), { CONTACTS: broken }, () => {});
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":"unavailable"}');
  });

  it("names POST in Allow on a 405", async () => {
    const response = await send(new Request("https://hatchmark.dev/api/contact"));
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("drops a filled honeypot silently", async () => {
    const response = await send(post({ ...VALID, website: "https://spam.example" }));
    expect(response.status).toBe(201);
    expect(await rows()).toHaveLength(0);
  });

  it(`limits each IP to ${RATE_LIMIT.max} contacts an hour`, async () => {
    const statuses = [];
    for (let i = 0; i < RATE_LIMIT.max + 2; i++) statuses.push((await send(post(VALID))).status);
    expect(statuses).toEqual([...Array(RATE_LIMIT.max).fill(201), 429, 429]);
    expect(await rows()).toHaveLength(RATE_LIMIT.max);

    const other = await send(post(VALID, { "CF-Connecting-IP": "198.51.100.7" }));
    expect(other.status).toBe(201);
  });

  it("sends Retry-After with a 429", async () => {
    for (let i = 0; i < RATE_LIMIT.max; i++) await send(post(VALID));
    const response = await send(post(VALID));
    expect(response.headers.get("Retry-After")).toBe(String(RATE_LIMIT.windowSeconds));
    expect(await response.json()).toEqual({ error: "rate_limited" });
  });

  it("does not count invalid submissions toward the limit", async () => {
    for (let i = 0; i < RATE_LIMIT.max + 1; i++) await send(post({ ...VALID, email: "x" }));
    expect((await send(post(VALID))).status).toBe(201);
  });

  it("lets an IP back in once the window has passed and prunes old attempts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
    for (let i = 0; i < RATE_LIMIT.max; i++) await send(post(VALID));
    vi.setSystemTime(new Date("2026-11-29T00:59:59Z"));
    expect((await send(post(VALID))).status).toBe(429);
    vi.setSystemTime(new Date("2026-11-29T01:00:00Z"));
    expect((await send(post(VALID))).status).toBe(201);
    const attempts = await raw.prepare("SELECT at FROM contact_attempts").all<{ at: number }>();
    expect(attempts.results).toHaveLength(1);
  });

  it("holds the limit under concurrent submissions", async () => {
    const responses = await Promise.all(Array.from({ length: 12 }, () => send(post(VALID))));
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(RATE_LIMIT.max);
    expect(await rows()).toHaveLength(RATE_LIMIT.max);
  });

  it("posts the contact to the webhook as plain text, without following redirects", async () => {
    const calls: Request[] = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      calls.push(new Request(input, init));
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response("ok");
    });
    await send(post({ ...VALID, name: "<!channel> *Ada*" }), {
      CONTACT_WEBHOOK_URL: "https://hooks.example.com/contact",
    });
    expect(calls.map((call) => call.url)).toEqual(["https://hooks.example.com/contact"]);
    expect(await calls[0]?.json()).toEqual({
      text: "New contact from hatchmark.dev",
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        { type: "section", text: { type: "plain_text", text: "New contact from hatchmark.dev" } },
        {
          type: "section",
          text: {
            type: "plain_text",
            text: "<!channel> *Ada* <ada@example.com>\nAnalytical Engines, team of 11-50\n\nWe want weekly revenue pages for the sales team.",
            emoji: false,
          },
        },
      ],
    });
  });

  it("logs a failed webhook without contact details", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    await send(post(VALID), { CONTACT_WEBHOOK_URL: "https://hooks.example.com/secret" });
    expect(errors.mock.calls).toEqual([["contact webhook answered 500"]]);
  });

  it.each([{}, { CONTACT_WEBHOOK_URL: "" }, { CONTACT_WEBHOOK_URL: "  " }])(
    "sends nothing with %j",
    async (config) => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      expect((await send(post(VALID), config)).status).toBe(201);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("still answers 201 when the webhook fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => {
      throw new Error("down");
    });
    const response = await send(post(VALID), {
      CONTACT_WEBHOOK_URL: "https://hooks.example.com/contact",
    });
    expect(response.status).toBe(201);
    expect(await rows()).toHaveLength(1);
  });

  it("is routed by the worker ahead of the assets", async () => {
    const assets: Request[] = [];
    const response = await worker.fetch(
      post(VALID),
      {
        CONTACTS: db,
        ASSETS: {
          async fetch(request) {
            assets.push(request);
            return new Response("asset");
          },
        },
      },
      { waitUntil() {} },
    );
    expect(response.status).toBe(201);
    expect(assets).toHaveLength(0);
  });
});
