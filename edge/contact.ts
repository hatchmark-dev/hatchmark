export const TEAM_SIZES = ["1-10", "11-50", "51-200", "201-1000", "1000+"] as const;

export const RATE_LIMIT = { max: 5, windowSeconds: 3600 };

const MAX_BODY_BYTES = 16 * 1024;
const MAX_LENGTH = { name: 100, email: 254, company: 100, note: 2000 };
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

export interface D1Result {
  meta: { changes: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

export interface ContactEnv {
  CONTACTS: D1Database;
  CONTACT_WEBHOOK_URL?: string;
}

export interface Contact {
  name: string;
  email: string;
  company: string;
  teamSize: (typeof TEAM_SIZES)[number];
  note: string;
}

export type ContactField = "name" | "email" | "company" | "teamSize" | "note";

export type ContactErrors = Partial<Record<ContactField, string>>;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseContact(
  input: Record<string, unknown>,
): { ok: true; contact: Contact } | { ok: false; errors: ContactErrors } {
  const contact = {
    name: text(input.name),
    email: text(input.email),
    company: text(input.company),
    teamSize: text(input.teamSize),
    note: text(input.note),
  };
  const errors: ContactErrors = {};
  if (!contact.name) errors.name = "Enter your name.";
  else if (contact.name.length > MAX_LENGTH.name) errors.name = "Use 100 characters or fewer.";
  if (!EMAIL.test(contact.email) || contact.email.length > MAX_LENGTH.email) {
    errors.email = "Enter a work email, like you@company.com.";
  }
  if (!contact.company) errors.company = "Enter your company.";
  else if (contact.company.length > MAX_LENGTH.company)
    errors.company = "Use 100 characters or fewer.";
  if (!(TEAM_SIZES as readonly string[]).includes(contact.teamSize))
    errors.teamSize = "Choose a team size.";
  if (contact.note.length > MAX_LENGTH.note) errors.note = "Use 2,000 characters or fewer.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, contact: contact as Contact };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

async function ipKey(request: Request): Promise<string> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isJson(contentType: string | null): boolean {
  return contentType?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > MAX_BODY_BYTES) {
    await request.body?.cancel();
    return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  if (!isJson(request.headers.get("Content-Type"))) {
    return json({ error: "unsupported_media_type" }, 415);
  }
  const body = await readBody(request);
  if (body === null) return json({ error: "too_large" }, 413);
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {}
  return json({ error: "invalid_json" }, 400);
}

async function store(
  env: ContactEnv,
  contact: Contact,
  key: string,
  now: number,
): Promise<boolean> {
  const cutoff = now - RATE_LIMIT.windowSeconds;
  const [, attempt] = await env.CONTACTS.batch([
    env.CONTACTS.prepare("DELETE FROM contact_attempts WHERE at <= ?").bind(cutoff),
    env.CONTACTS.prepare(
      "INSERT INTO contact_attempts (ip_key, at) SELECT ?1, ?2 WHERE (SELECT count(*) FROM contact_attempts WHERE ip_key = ?1) < ?3",
    ).bind(key, now, RATE_LIMIT.max),
    env.CONTACTS.prepare(
      "INSERT INTO contacts (created_at, name, email, company, team_size, note) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1",
    ).bind(
      new Date(now * 1000).toISOString(),
      contact.name,
      contact.email,
      contact.company,
      contact.teamSize,
      contact.note,
    ),
  ]);
  return attempt?.meta.changes === 1;
}

export function notification(contact: Contact): unknown {
  const lines = [
    `${contact.name} <${contact.email}>`,
    `${contact.company}, team of ${contact.teamSize}`,
    ...(contact.note ? ["", contact.note] : []),
  ];
  return {
    text: "New contact from hatchmark.dev",
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: "section", text: { type: "plain_text", text: "New contact from hatchmark.dev" } },
      { type: "section", text: { type: "plain_text", text: lines.join("\n"), emoji: false } },
    ],
  };
}

async function notify(url: string, contact: Contact): Promise<void> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(notification(contact)),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error(`contact webhook answered ${response.status}`);
  } catch (error) {
    console.error(`contact webhook failed: ${error instanceof Error ? error.name : "unknown"}`);
  }
}

export async function handleContact(
  request: Request,
  env: ContactEnv,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  const input = await readJson(request);
  if (input instanceof Response) return input;
  if (text(input.website)) return json({ ok: true }, 201);

  const parsed = parseContact(input);
  if (!parsed.ok) return json({ error: "invalid", fields: parsed.errors }, 422);
  const { contact } = parsed;

  let stored: boolean;
  try {
    stored = await store(env, contact, await ipKey(request), Math.floor(Date.now() / 1000));
  } catch {
    console.error("contact store failed");
    return json({ error: "unavailable" }, 503);
  }
  if (!stored) {
    return json({ error: "rate_limited" }, 429, {
      "Retry-After": String(RATE_LIMIT.windowSeconds),
    });
  }
  const webhook = env.CONTACT_WEBHOOK_URL?.trim();
  if (webhook) waitUntil(notify(webhook, contact));
  return json({ ok: true }, 201);
}
