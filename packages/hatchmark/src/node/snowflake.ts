import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { DuckDBConnection } from "@duckdb/node-api";
import { quote } from "../compiler/index.js";
import type { DatabaseSource } from "../spec/index.js";
import { authority, type Reply, sendThrough } from "./credentials.js";
import { type DatabaseCode, DatabaseError } from "./database.js";
import { startEgressGuard } from "./egress.js";
import { caBundle, networkSettings, proxyProblem } from "./network.js";
import { retryAfterSeconds } from "./posthog.js";

export type SnowflakeSource = Extract<DatabaseSource, { type: "snowflake" }>;

/** The table that holds a Snowflake source's result while one command reads it. */
export const SNOWFLAKE_TABLE = "hm_snowflake";

const RAW_TABLE = "hm_snowflake_raw";

const REQUEST_TIMEOUT_MS = 120_000;

const POLL_INITIAL_MS = 200;

const POLL_MAX_MS = 2_000;

const JWT_LIFETIME_SECONDS = 300;

export interface SnowflakeRowType {
  name: string;
  type: string;
  precision?: number | null;
  scale?: number | null;
  nullable?: boolean;
  collation?: string | null;
}

interface SnowflakePartitionInfo {
  rowCount?: number;
}

interface SnowflakeApiResponse {
  code?: string;
  message?: string;
  sqlState?: string;
  statementHandle?: string;
  statementStatusUrl?: string;
  resultSetMetaData?: {
    numRows?: number;
    format?: string;
    rowType?: SnowflakeRowType[];
    partitionInfo?: SnowflakePartitionInfo[];
  };
  data?: (string | null)[][];
}

export interface SnowflakeCredential {
  user: string;
  privateKey: KeyObject;
  hidden: string[];
}

type ColumnType = { type: string; binary?: boolean } | { unreadable: string };

/** The Snowflake origin URL for a source, without a trailing slash. */
export function snowflakeOrigin(source: Pick<SnowflakeSource, "account" | "host">): string {
  if (source.host !== undefined) return new URL(source.host).href.replace(/\/+$/, "");
  const hostAccount = source.account.toLowerCase().replaceAll("_", "-");
  return `https://${hostAccount}.snowflakecomputing.com`;
}

/**
 * The account segment Snowflake expects in JWT iss and sub claims: uppercased and without region
 * or cloud suffixes when the account identifier is a locator such as xy12345.us-east-1.
 */
export function snowflakeJwtAccount(account: string): string {
  return (account.split(".")[0] ?? account).toUpperCase();
}

/** Double-quotes a Snowflake identifier. */
export const snowflakeQuote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Renders a validated table, schema.table or database.schema.table reference for Snowflake SQL. */
export function snowflakeTableRef(table: string): string {
  return table
    .split(".")
    .map((part) => (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(part) ? part : snowflakeQuote(part)))
    .join(".");
}

/** Maps a Snowflake SQL REST API v2 rowType descriptor to its DuckDB column type. */
export function snowflakeColumnType(column: SnowflakeRowType): ColumnType {
  const wire = column.type.toLowerCase();
  if (wire === "fixed") {
    const precision = column.precision ?? 38;
    const scale = column.scale ?? 0;
    if (precision > 38 || scale > 38) {
      return {
        unreadable: `a Snowflake NUMBER(${precision},${scale}), with more than the 38 digits DuckDB keeps`,
      };
    }
    if (scale === 0 && precision <= 18) return { type: "BIGINT" };
    if (scale > precision) return { type: `DECIMAL(${scale},${scale})` };
    return { type: `DECIMAL(${precision},${scale})` };
  }
  if (wire === "real") return { type: "DOUBLE" };
  if (wire === "boolean") return { type: "BOOLEAN" };
  if (wire === "date") return { type: "DATE" };
  if (wire === "timestamp_ntz") return { type: "TIMESTAMP" };
  if (wire === "timestamp_ltz" || wire === "timestamp_tz") {
    return { type: "TIMESTAMP WITH TIME ZONE" };
  }
  if (wire === "binary") return { type: "BLOB", binary: true };
  if (
    wire === "text" ||
    wire === "time" ||
    wire === "variant" ||
    wire === "object" ||
    wire === "array" ||
    wire === "geography" ||
    wire === "geometry"
  ) {
    return { type: "VARCHAR" };
  }
  return { type: "VARCHAR" };
}

function epochToTimestamp(raw: string, withTz: boolean): string {
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [secStr = "0", fracStr = ""] = unsigned.split(".");
  const micros = Number(fracStr.padEnd(6, "0").slice(0, 6));
  const subMicro = /[1-9]/.test(fracStr.slice(6));
  let totalSeconds = Number(secStr);
  let outMicros = micros;
  if (negative) {
    const floorMicros = micros + (subMicro ? 1 : 0);
    if (floorMicros > 0) {
      totalSeconds = -(totalSeconds + 1);
      outMicros = 1_000_000 - floorMicros;
    } else {
      totalSeconds = -totalSeconds;
    }
  }
  const iso = new Date(totalSeconds * 1000).toISOString();
  const base = `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
  const frac = outMicros > 0 ? `.${String(outMicros).padStart(6, "0")}` : "";
  return withTz ? `${base}${frac}+00:00` : `${base}${frac}`;
}

function secondsToTime(raw: string): string {
  const [secStr = "0", fracStr = ""] = raw.split(".");
  const total = Number(secStr);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const trimmedFrac = fracStr.replace(/0+$/, "");
  const base = [hours, minutes, seconds].map((n) => String(n).padStart(2, "0")).join(":");
  return trimmedFrac.length > 0 ? `${base}.${trimmedFrac}` : base;
}

/** Converts one Snowflake SQL REST API v2 string cell into a DuckDB-parseable string value. */
export function formatSnowflakeValue(value: string | null, wireType: string): string | null {
  if (value === null) return null;
  const wire = wireType.toLowerCase();
  if (wire === "date" && /^-?\d+$/.test(value)) {
    return new Date(Number(value) * 86_400_000).toISOString().slice(0, 10);
  }
  if (wire === "timestamp_ntz" && /^-?\d+(?:\.\d+)?$/.test(value)) {
    return epochToTimestamp(value, false);
  }
  if (wire === "timestamp_ltz" && /^-?\d+(?:\.\d+)?$/.test(value)) {
    return epochToTimestamp(value, true);
  }
  if (wire === "timestamp_tz") {
    const first = value.split(/\s+/)[0] ?? "";
    if (/^-?\d+(?:\.\d+)?$/.test(first)) return epochToTimestamp(first, true);
  }
  if (wire === "time" && /^\d+(?:\.\d+)?$/.test(value)) {
    return secondsToTime(value);
  }
  return value;
}

/** Mints an RS256 key-pair JWT for Snowflake SQL REST API v2 authentication. */
export function signSnowflakeJwt(options: {
  account: string;
  user: string;
  privateKey: KeyObject;
  nowSeconds?: number;
  lifetimeSeconds?: number;
}): string {
  const publicDer = createPublicKey(options.privateKey).export({ type: "spki", format: "der" });
  const fingerprint = `SHA256:${createHash("sha256").update(publicDer).digest("base64")}`;
  const qualifiedUser = `${snowflakeJwtAccount(options.account)}.${options.user.toUpperCase()}`;
  const iat = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = iat + (options.lifetimeSeconds ?? JWT_LIFETIME_SECONDS);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: `${qualifiedUser}.${fingerprint}`,
      sub: qualifiedUser,
      iat,
      exp,
    }),
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(signingInput), options.privateKey).toString(
    "base64url",
  );
  return `${signingInput}.${signature}`;
}

function collectSecrets(values: (string | undefined)[]): string[] {
  const out = new Set<string>();
  for (const v of values) {
    if (v === undefined || v.length < 4) continue;
    out.add(v);
    for (const piece of v.split(/\r?\n|\\n|[{}":,]/)) {
      if (piece.length >= 16) out.add(piece);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function redactHidden(text: string, hidden: readonly string[]): string {
  let out = text;
  for (const secret of hidden) {
    if (secret.length >= 4) out = out.split(secret).join("***");
  }
  return out;
}

/**
 * Parses a Snowflake key-pair credential from the source's environment variable: a PEM private key,
 * a path to a PEM or JSON credential file, or a JSON string with private_key (or private_key_path),
 * optional user, and optional passphrase.
 */
export async function parseSnowflakeCredential(
  name: string,
  source: SnowflakeSource,
  value: string,
): Promise<SnowflakeCredential> {
  const text = value
    .trim()
    .replace(/^(['"])([\s\S]*)\1$/, "$2")
    .trim();
  const forms = `set ${source.env} to the path of a PEM private key or JSON credential file, or its contents`;
  const refuse = (detail: string, help = forms): never => {
    throw new DatabaseError(
      "HM2041",
      `the Snowflake credential in ${source.env} for database source "${name}" ${detail}`,
      help,
    );
  };
  if (text === "") refuse("is empty");
  let raw = text;
  let fileContent: string | undefined;
  if (!text.startsWith("{") && !text.startsWith("-----BEGIN")) {
    if (/[\r\n]/.test(text)) {
      refuse("is neither a PEM private key, JSON nor a file path");
    }
    fileContent = await readFile(text, "utf8").catch(() => undefined);
    if (fileContent === undefined) {
      refuse("names a file that cannot be read");
    }
    raw = (fileContent as string).trim();
  }
  let pem: string | undefined;
  let passphrase: string | undefined;
  let jsonUser: string | undefined;
  if (raw.startsWith("{")) {
    let parsed: Record<string, unknown> = {};
    try {
      const candidate = JSON.parse(raw) as unknown;
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        refuse("is not a JSON object");
      }
      parsed = candidate as Record<string, unknown>;
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      refuse("is not valid JSON");
    }
    if (typeof parsed.user === "string" && parsed.user.trim() !== "") {
      jsonUser = parsed.user.trim();
    }
    if (typeof parsed.passphrase === "string" && parsed.passphrase !== "") {
      passphrase = parsed.passphrase;
    }
    if (typeof parsed.private_key === "string" && parsed.private_key.trim() !== "") {
      pem = parsed.private_key.replaceAll("\\n", "\n").trim();
    } else if (
      typeof parsed.private_key_path === "string" &&
      parsed.private_key_path.trim() !== ""
    ) {
      const keyFile = await readFile(parsed.private_key_path.trim(), "utf8").catch(() => undefined);
      if (keyFile === undefined) {
        refuse("names a private_key_path file that cannot be read");
      }
      pem = (keyFile as string).trim();
    } else {
      refuse("is JSON without private_key or private_key_path");
    }
  } else {
    pem = raw.replaceAll("\\n", "\n").trim();
  }
  if (pem === undefined || !pem.startsWith("-----BEGIN")) {
    return refuse("is not a PEM private key");
  }
  const user = source.user ?? jsonUser;
  if (user === undefined || user === "") {
    return refuse(
      "has no Snowflake user",
      `set user on source "${name}" in hatchmark.yaml, or include "user" in the credential JSON`,
    );
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({
      key: pem,
      ...(passphrase !== undefined ? { passphrase } : {}),
    });
  } catch {
    return refuse(
      "is not a readable RSA private key (if encrypted, provide its passphrase in a JSON credential)",
      "use an RSA private key in PKCS#8 PEM format, or a JSON credential with private_key and passphrase",
    );
  }
  if (privateKey.asymmetricKeyType !== "rsa") {
    return refuse(
      `uses a ${privateKey.asymmetricKeyType ?? "non-RSA"} key; Snowflake key-pair authentication requires an RSA key`,
      "generate a 2048-bit or larger RSA key pair for Snowflake key-pair authentication",
    );
  }
  const hidden = collectSecrets([value, fileContent, pem, passphrase]);
  return { user, privateKey, hidden };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function parseJsonBody(body: string): SnowflakeApiResponse | undefined {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as SnowflakeApiResponse;
    }
  } catch {}
  return undefined;
}

function errorDetail(body: string, hidden: readonly string[]): { code?: string; detail: string } {
  const cleanBody = redactHidden(body, hidden);
  const json = parseJsonBody(cleanBody);
  const detail =
    typeof json?.message === "string" && json.message.trim() !== ""
      ? json.message.trim()
      : cleanBody.trim().slice(0, 300) || "no details";
  return {
    ...(typeof json?.code === "string" ? { code: json.code } : {}),
    detail,
  };
}

function mapHttpError(
  name: string,
  source: SnowflakeSource,
  origin: string,
  reply: Reply,
  hidden: readonly string[],
): DatabaseError {
  const { status } = reply;
  const { code, detail } = errorDetail(reply.body, hidden);
  if (status === 401 || status === 403) {
    return new DatabaseError(
      "HM2041",
      `Snowflake at ${origin} refused the key-pair credential in ${source.env} for source "${name}": ${detail}`,
      "check account, user, role, and that the public key matching this private key is registered on the Snowflake user",
    );
  }
  if (status === 429) {
    const seconds = retryAfterSeconds([reply.headers["retry-after"]].flat()[0]);
    return new DatabaseError(
      "HM2059",
      `Snowflake at ${origin} is limiting requests for source "${name}": ${detail}${seconds !== undefined ? `; it asks to retry after ${seconds} s` : ""}`,
      "run the command again after that, and set max_age so builds reuse the local copy",
    );
  }
  if (status === 422) {
    if (
      source.table !== undefined &&
      (code === "002003" || /does not exist or not authorized/i.test(detail))
    ) {
      return new DatabaseError(
        "HM2042",
        `table "${source.table}" of database source "${name}" is not in the database`,
        "check the table name, database, schema and role, and that the Snowflake user may read it",
      );
    }
    if (code === "000606" || /no active warehouse/i.test(detail)) {
      return new DatabaseError(
        "HM2041",
        `Snowflake has no active warehouse for source "${name}": ${detail}`,
        `set warehouse on source "${name}" in hatchmark.yaml, or assign a default warehouse to the Snowflake user`,
      );
    }
    if (source.query !== undefined) {
      return new DatabaseError(
        "HM2051",
        `the query of database source "${name}" fails in Snowflake: ${detail}`,
        "run the query in Snowflake to fix it. Hatchmark reads it as SELECT * FROM (<query>) AS hm_q, so it must be one SELECT",
      );
    }
    return new DatabaseError("HM2015", `database source "${name}" failed in Snowflake: ${detail}`);
  }
  const errCode: DatabaseCode = status === 408 || status >= 500 ? "HM2041" : "HM2015";
  return new DatabaseError(
    errCode,
    `Snowflake at ${origin} answered ${status} for source "${name}": ${detail}`,
    "check account, warehouse and network access, and run the command again",
  );
}

interface StatementResult {
  rowType: SnowflakeRowType[];
  rows: (string | null)[][];
}

async function executeStatement(options: {
  name: string;
  source: SnowflakeSource;
  credential: SnowflakeCredential;
  env: Readonly<Record<string, string | undefined>>;
  sql: string;
  pollInitialMs?: number;
  pollMaxMs?: number;
}): Promise<StatementResult> {
  const { name, source, credential, env, sql } = options;
  const origin = snowflakeOrigin(source);
  const submitUrl = new URL(`${origin}/api/v2/statements?nullable=true`);
  const network = networkSettings(env);
  const tls = submitUrl.protocol === "https:";
  const proxy = network.proxies[tls ? "https" : "http"];
  if (
    proxy !== undefined &&
    "problem" in proxy &&
    !proxy.bypass(submitUrl.hostname, Number(submitUrl.port || (tls ? 443 : 80)))
  ) {
    throw proxyProblem(proxy);
  }
  const ca = tls ? await caBundle(network) : undefined;
  const guard = await startEgressGuard([authority(submitUrl)], network.proxies, {
    blockLinkLocal: true,
  });
  const send = sendThrough(guard, ca);
  const hidden = [...credential.hidden];
  const request = async (url: URL, method: "GET" | "POST", body?: string): Promise<Reply> => {
    const token = signSnowflakeJwt({
      account: source.account,
      user: credential.user,
      privateKey: credential.privateKey,
    });
    hidden.push(token);
    try {
      return await send({
        url,
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "x-snowflake-authorization-token-type": "KEYPAIR_JWT",
          accept: "application/json",
          "user-agent": "hatchmark",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (error) {
      const refused = guard.refused[0];
      throw new DatabaseError(
        "HM2041",
        refused === undefined
          ? redactHidden(
              `cannot reach Snowflake at ${origin} for source "${name}": ${message(error)}`,
              hidden,
            )
          : `Hatchmark does not send source "${name}"'s credential to ${refused}`,
        "check account or host, and that this machine can reach Snowflake",
      );
    }
  };

  const isInProgressStatus = (reply: Reply, polled: boolean): SnowflakeApiResponse | undefined => {
    if (reply.status === 202) return parseJsonBody(reply.body) ?? {};
    // Snowflake SQL API v2 returns HTTP 429 with a QueryStatus body while an async statement is still running.
    if (polled && reply.status === 429) {
      const body = parseJsonBody(reply.body);
      if (
        body !== undefined &&
        (body.statementHandle !== undefined || body.statementStatusUrl !== undefined) &&
        (body.code === "333333" || body.code === "333334" || body.statementStatusUrl !== undefined)
      ) {
        return body;
      }
    }
    return undefined;
  };

  const pollUntilDone = async (initial: Reply, retryUrl?: URL): Promise<SnowflakeApiResponse> => {
    let reply = initial;
    let polled = retryUrl !== undefined;
    let delay = options.pollInitialMs ?? POLL_INITIAL_MS;
    const maxDelay = options.pollMaxMs ?? POLL_MAX_MS;
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    for (;;) {
      const progress = isInProgressStatus(reply, polled);
      if (progress === undefined) break;
      const statusUrl = progress.statementStatusUrl;
      const handle = progress.statementHandle;
      if (retryUrl === undefined && statusUrl === undefined && handle === undefined) {
        throw new DatabaseError(
          "HM2041",
          `Snowflake at ${origin} returned ${reply.status} without a statementHandle for source "${name}"`,
          "run the command again",
        );
      }
      const retryAfter =
        reply.status === 429
          ? retryAfterSeconds([reply.headers["retry-after"]].flat()[0])
          : undefined;
      const waitMs = retryAfter !== undefined ? Math.max(delay, retryAfter * 1000) : delay;
      if (Date.now() + waitMs >= deadline) {
        throw new DatabaseError(
          "HM2041",
          `Snowflake query for source "${name}" did not finish within ${REQUEST_TIMEOUT_MS / 1000} s`,
          "narrow the query or use a larger warehouse",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      delay = Math.min(maxDelay, Math.round(delay * 1.5));
      const nextUrl =
        retryUrl ??
        new URL(
          `${origin}${
            statusUrl?.startsWith("/api/v2/statements/")
              ? statusUrl
              : `/api/v2/statements/${encodeURIComponent(handle as string)}`
          }`,
        );
      reply = await request(nextUrl, "GET");
      polled = true;
    }
    if (reply.status !== 200) {
      throw mapHttpError(name, source, origin, reply, hidden);
    }
    const parsed = parseJsonBody(reply.body);
    if (parsed === undefined) {
      throw new DatabaseError(
        "HM2041",
        `Snowflake at ${origin} did not answer source "${name}" with JSON`,
        "check account or host",
      );
    }
    // Snowflake SQL API v2 returns HTTP 200 with code 391908 when the result was truncated.
    if (parsed.code === "391908") {
      throw new DatabaseError(
        "HM2041",
        `Snowflake returned a truncated result (code 391908) for source "${name}": ${redactHidden(parsed.message ?? "result set truncated", hidden)}`,
        "narrow the query or filter rows so Snowflake returns the complete result set",
      );
    }
    return parsed;
  };

  try {
    const payload = JSON.stringify({
      statement: sql,
      timeout: Math.floor(REQUEST_TIMEOUT_MS / 1000),
      ...(source.database !== undefined ? { database: source.database } : {}),
      ...(source.schema !== undefined ? { schema: source.schema } : {}),
      ...(source.warehouse !== undefined ? { warehouse: source.warehouse } : {}),
      ...(source.role !== undefined ? { role: source.role } : {}),
      parameters: {
        TIMEZONE: "UTC",
        BINARY_OUTPUT_FORMAT: "HEX",
        MULTI_STATEMENT_COUNT: "1",
      },
    });
    const first = await pollUntilDone(await request(submitUrl, "POST", payload));
    const meta = first.resultSetMetaData;
    const rowType = meta?.rowType;
    if (!Array.isArray(rowType)) {
      throw new DatabaseError(
        "HM2041",
        `Snowflake at ${origin} answered source "${name}" without resultSetMetaData.rowType`,
        "check that the query is a SELECT returning rows",
      );
    }
    if (!Array.isArray(first.data)) {
      throw new DatabaseError(
        "HM2041",
        `Snowflake at ${origin} answered source "${name}" without result rows`,
        "run the command again",
      );
    }
    const partitions = meta?.partitionInfo ?? [];
    const expectedFirst = partitions[0]?.rowCount;
    if (expectedFirst !== undefined && first.data.length !== expectedFirst) {
      throw new DatabaseError(
        "HM2041",
        `Snowflake answered source "${name}" with ${first.data.length} rows in partition 0, expected ${expectedFirst}`,
        "run the command again",
      );
    }
    const rows: (string | null)[][] = [...first.data];
    const partitionCount = Math.max(1, partitions.length);
    if (partitionCount > 1) {
      const handle = first.statementHandle;
      if (handle === undefined || handle === "") {
        throw new DatabaseError(
          "HM2041",
          `Snowflake answered source "${name}" with ${partitionCount} partitions but no statementHandle`,
          "run the command again",
        );
      }
      for (let p = 1; p < partitionCount; p++) {
        const partUrl = new URL(
          `${origin}/api/v2/statements/${encodeURIComponent(handle)}?partition=${p}`,
        );
        const part = await pollUntilDone(await request(partUrl, "GET"), partUrl);
        if (!Array.isArray(part.data)) {
          throw new DatabaseError(
            "HM2041",
            `Snowflake answered source "${name}" partition ${p} without rows`,
            "run the command again",
          );
        }
        const expectedCount = partitions[p]?.rowCount;
        if (expectedCount !== undefined && part.data.length !== expectedCount) {
          throw new DatabaseError(
            "HM2041",
            `Snowflake answered source "${name}" with ${part.data.length} rows in partition ${p}, expected ${expectedCount}`,
            "run the command again",
          );
        }
        for (const row of part.data) rows.push(row);
      }
    }
    if (typeof meta?.numRows === "number" && rows.length !== meta.numRows) {
      throw new DatabaseError(
        "HM2041",
        `Snowflake answered source "${name}" with ${rows.length} rows total, expected ${meta.numRows}`,
        "run the command again",
      );
    }
    return { rowType, rows };
  } finally {
    await guard.close();
  }
}

/**
 * Runs a Snowflake source's schema probe (and when rows is true, its projected data query) over
 * Snowflake SQL REST API v2 and loads the result into SNOWFLAKE_TABLE on the DuckDB connection.
 */
export async function loadSnowflake(
  connection: DuckDBConnection,
  options: {
    name: string;
    source: SnowflakeSource;
    secret: string;
    env: Readonly<Record<string, string | undefined>>;
    statement?: string;
    rows: boolean;
    projection?: readonly string[] | null;
  },
): Promise<{ hidden: string[] }> {
  const { name, source, secret, env, statement } = options;
  const credential = await parseSnowflakeCredential(name, source, secret);
  const fromClause =
    statement !== undefined
      ? `(
${statement}
) AS hm_q`
      : snowflakeTableRef(source.table ?? "");
  const probe = await executeStatement({
    name,
    source,
    credential,
    env,
    sql: `SELECT * FROM ${fromClause} LIMIT 0`,
  });
  const seen = new Map<string, string>();
  const columns = probe.rowType.map((col) => {
    const other = seen.get(col.name.toLowerCase());
    if (col.name === "" || other !== undefined) {
      throw new DatabaseError(
        "HM2051",
        col.name === ""
          ? `the query of database source "${name}" returns a column without a name`
          : `the query of database source "${name}" returns two columns named "${other}" and "${col.name}"`,
        "give every column its own name with AS",
      );
    }
    seen.set(col.name.toLowerCase(), col.name);
    const mapped = snowflakeColumnType(col);
    if ("unreadable" in mapped) {
      throw new DatabaseError(
        "HM2043",
        `column "${col.name}" of database source "${name}" is ${mapped.unreadable}`,
        `cast it in the source's query, such as SELECT CAST(${snowflakeQuote(col.name)} AS NUMBER(38, 6)) AS ${snowflakeQuote(col.name)}, or to FLOAT`,
      );
    }
    return {
      name: col.name,
      wireType: col.type.toLowerCase(),
      precision: col.precision ?? null,
      scale: col.scale ?? null,
      duckdbType: mapped.type,
      binary: mapped.binary === true,
    };
  });
  if (columns.length === 0) {
    throw new DatabaseError(
      "HM2051",
      `the query of database source "${name}" returns no columns`,
      "select at least one column",
    );
  }
  if (!options.rows) {
    await connection.run(
      `CREATE TABLE ${SNOWFLAKE_TABLE} (${columns.map((c) => `${quote(c.name)} ${c.duckdbType}`).join(", ")})`,
    );
    return { hidden: credential.hidden };
  }
  const wanted =
    options.projection === null || options.projection === undefined
      ? undefined
      : new Set(options.projection.map((c) => c.toLowerCase()));
  const matched =
    wanted === undefined ? columns : columns.filter((c) => wanted.has(c.name.toLowerCase()));
  const selected = matched.length > 0 ? matched : columns.slice(0, 1);
  const selectedSet = new Set(selected.map((c) => c.name));
  const selectSql = selected.map((c) => snowflakeQuote(c.name)).join(", ");
  const answer = await executeStatement({
    name,
    source,
    credential,
    env,
    sql: `SELECT ${selectSql} FROM ${fromClause}`,
  });
  const drifted =
    answer.rowType.length !== selected.length ||
    answer.rowType.some((read, i) => {
      const expected = selected[i];
      if (expected === undefined) return true;
      const mapped = snowflakeColumnType(read);
      return (
        read.name !== expected.name ||
        read.type.toLowerCase() !== expected.wireType ||
        (read.precision ?? null) !== expected.precision ||
        (read.scale ?? null) !== expected.scale ||
        "unreadable" in mapped ||
        mapped.type !== expected.duckdbType
      );
    });
  if (drifted) {
    throw new DatabaseError(
      "HM2015",
      `the columns or column types of database source "${name}" changed while the command ran`,
      "run the command again",
    );
  }
  await connection.run(
    `CREATE TABLE ${RAW_TABLE} (${selected.map((c) => `${quote(c.name)} VARCHAR`).join(", ")})`,
  );
  const appender = await connection.createAppender(RAW_TABLE);
  try {
    for (const row of answer.rows) {
      if (!Array.isArray(row) || row.length !== selected.length) {
        throw new DatabaseError(
          "HM2041",
          `Snowflake answered source "${name}" with a row that does not match its columns`,
          "run the command again",
        );
      }
      for (const [i, col] of selected.entries()) {
        const formatted = formatSnowflakeValue(row[i] ?? null, col.wireType);
        if (formatted === null) appender.appendNull();
        else appender.appendVarchar(formatted);
      }
      appender.endRow();
    }
    appender.flushSync();
  } finally {
    appender.closeSync();
  }
  const projectionExprs = columns.map((c) => {
    const q = quote(c.name);
    if (!selectedSet.has(c.name)) return `CAST(NULL AS ${c.duckdbType}) AS ${q}`;
    if (c.binary) return `from_hex(${q}) AS ${q}`;
    return `CAST(${q} AS ${c.duckdbType}) AS ${q}`;
  });
  await connection.run(
    `CREATE TABLE ${SNOWFLAKE_TABLE} AS SELECT ${projectionExprs.join(", ")} FROM ${RAW_TABLE}`,
  );
  await connection.run(`DROP TABLE ${RAW_TABLE}`);
  return { hidden: credential.hidden };
}
