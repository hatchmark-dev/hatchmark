import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type DuckDBConnection, DuckDBInstance, type DuckDBValue } from "@duckdb/node-api";
import { canonicalJson, quote } from "../compiler/index.js";
import {
  type DatabaseSchema,
  type DatabaseSource,
  type Filter,
  isRemoteSource,
  type RemoteSource,
} from "../spec/index.js";
import { installExtension, networkSettings, operatorEnvironment } from "./network.js";
import { loadPosthog, POSTHOG_TABLE, type PosthogSource, posthogOrigin } from "./posthog.js";
import { createRemoteStore } from "./remote.js";
import { ownScratch, type Scratch } from "./scratch.js";
import {
  loadSnowflake,
  SNOWFLAKE_TABLE,
  type SnowflakeSource,
  snowflakeOrigin,
} from "./snowflake.js";
import { copyPath, literalGlob, shownPath, stateDir } from "./state.js";
import {
  loadStripe,
  redactStripe,
  STRIPE_TABLE,
  type StripeSource,
  stripeOrigin,
} from "./stripe.js";

export const DATABASE_DIR = ".hatchmark/cache/v1/s";

const FORMAT = 1;

const CHECKS = ".checks.json";

const CONNECT_TIMEOUT_MS = 30_000;

const DEADLOCK_ATTEMPTS = 3;

export type DatabaseCode =
  | "HM2015"
  | "HM2040"
  | "HM2041"
  | "HM2042"
  | "HM2043"
  | "HM2044"
  | "HM2045"
  | "HM2046"
  | "HM2047"
  | "HM2048"
  | "HM2049"
  | "HM2051"
  | "HM2053"
  | "HM2054"
  | "HM2055"
  | "HM2056"
  | "HM2059";

/** A failure to reach or read a database, with its diagnostic code and a redacted message. */
export class DatabaseError extends Error {
  constructor(
    readonly code: DatabaseCode,
    message: string,
    readonly help?: string,
  ) {
    super(message);
  }
}

/** A Parquet copy of a database source's rows. */
export interface DatabaseCopy extends DatabaseSchema {
  /** Project-relative POSIX path of the copy. */
  file: string;
  stored_at: string;
  /** The columns the copy holds, when it holds fewer than the source has. */
  copied?: string[];
}

interface Header {
  format: number;
  key: string;
  source: string;
  select: Select;
  stored_at: string;
  columns: { name: string; type: string }[];
  decimals: string[];
  /** MySQL text columns, checked against the collation per use (HM2046). */
  texts: string[];
  /** Date-times of a MySQL query that are DATETIME or TIMESTAMP, which is unknown (HM2045). */
  ambiguous: string[];
  /** PostgreSQL "char" columns, whose space value DuckDB reads as "" (HM2043 when read). */
  chars?: string[];
  /** SQL Server char(n) and nchar(n) columns, read without their padding and checked trimmed (HM2046). */
  padded?: string[];
  base: string;
  copied?: string[];
}

/** The text columns a query compares, and how, for checking a MySQL collation (HM2046). */
export interface TextUse {
  /** Columns the query groups by or counts distinct values of. */
  grouped: string[];
  filters: Filter[];
  /** Columns of select controls, whose values a reader may bind. */
  selected: string[];
  /** The query runs SQL written in the project, which may read any column. */
  sql: boolean;
}

interface Select {
  type: DatabaseSource["type"];
  table?: string;
  query_sha256?: string;
  host?: string;
  project?: number;
  account?: string;
  user?: string;
  warehouse?: string;
  database?: string;
  schema?: string;
  role?: string;
}

/**
 * The columns a copy must hold, as the project's queries name them; null or absent for every column.
 * A source with read: copy always gets every column.
 */
export type Projection = readonly string[] | null;

export interface DatabaseStore {
  /** The copy of the source's rows, fetched when no copy is young enough. */
  copy(name: string, source: DatabaseSource | RemoteSource): Promise<DatabaseCopy>;
  /** Sets the columns each later copy holds, by source; a source left out gets every column. */
  project(columns: Readonly<Record<string, Projection>>): void;
  /**
   * The source's columns without fetching rows: from the database when its variable is set, else
   * from the newest local copy of the same table or query. Throws DatabaseError.
   */
  describe(name: string, source: DatabaseSource): Promise<DatabaseSchema>;
  /**
   * Stops with HM2046 when MySQL's collation would group, count or filter the copied rows of these
   * columns differently from their bytes. Connects only for checks the copy has not passed yet.
   */
  verify(name: string, source: DatabaseSource, use: TextUse): Promise<void>;
  /** Stops with HM2043 when the query reads a PostgreSQL "char" column that describe found. */
  checkChars(name: string, source: DatabaseSource, use: TextUse): void;
  /** The PostgreSQL "char" columns of the source's copy. */
  chars(name: string, source: DatabaseSource): Promise<readonly string[]>;
  /**
   * A new read-only PostgreSQL session for queries pushed to the database: every query of one
   * session sees one snapshot. Closed by its owner, or with the store.
   */
  session(name: string, source: DatabaseSource): Promise<DatabaseSession>;
  /**
   * The directory that holds the store's copies in place of .hatchmark in the project:
   * HATCHMARK_STATE_DIR when set.
   */
  readonly state?: string;
  /** The project directory the store's copies belong to. */
  readonly root?: string;
  close(): Promise<void>;
}

/** Queries pushed to one source's database, in one REPEATABLE READ READ ONLY transaction. */
export interface DatabaseSession {
  /** The source's rows in the database's own SQL: a schema-qualified table or a derived table. */
  relation: string;
  /** Runs DuckDB SQL that reads the database through postgres_query('hm_db', ...). */
  query(sql: string): Promise<{ types: string[]; rows: DuckDBValue[][] }>;
  /** Ends the transaction and the connection. */
  close(): Promise<void>;
}

/** The source's column names a projection keeps, in the source's order; undefined for all. */
function projected(
  columns: Projection | undefined,
  remote: readonly { name: string }[],
): string[] | undefined {
  if (columns === null || columns === undefined) return undefined;
  const wanted = new Set(columns.map((c) => c.toLowerCase()));
  const kept = remote.filter((c) => wanted.has(c.name.toLowerCase())).map((c) => c.name);
  if (kept.length === remote.length) return undefined;
  return kept.length > 0 ? kept : remote.slice(0, 1).map((c) => c.name);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const selectOf = (source: DatabaseSource): Select => ({
  type: source.type,
  ...("table" in source && source.table !== undefined ? { table: source.table } : {}),
  ...(source.query !== undefined ? { query_sha256: sha256(source.query) } : {}),
  ...(source.type === "posthog" ? { host: posthogOrigin(source), project: source.project } : {}),
  ...(source.type === "stripe" && source.host !== undefined ? { host: stripeOrigin(source) } : {}),
  ...(source.type === "snowflake"
    ? {
        account: source.account,
        ...(source.user !== undefined ? { user: source.user } : {}),
        ...(source.warehouse !== undefined ? { warehouse: source.warehouse } : {}),
        ...(source.database !== undefined ? { database: source.database } : {}),
        ...(source.schema !== undefined ? { schema: source.schema } : {}),
        ...(source.role !== undefined ? { role: source.role } : {}),
        ...(source.host !== undefined ? { host: snowflakeOrigin(source) } : {}),
      }
    : {}),
});

const maxAgeMs = (source: DatabaseSource): number | undefined => {
  const age = source.max_age;
  if (age === undefined || (source.type === "postgres" && source.read === "aggregate")) {
    return undefined;
  }
  if ("minutes" in age) return age.minutes * 60_000;
  if ("hours" in age) return age.hours * 3_600_000;
  return age.days * 86_400_000;
};

const PARAM_VALUE = String.raw`\s*=\s*)('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"(?=[\s;]|$)|(?:\\.|\S)+)`;
const PASSWORD_PARAM = new RegExp(`\\b((?:password|passwd|pwd)${PARAM_VALUE}`, "gi");
const SECRET_QUERY_KEYS = new Set(["password", "sslpassword", "oauth_client_secret"]);
const SECRET_PARAM = new RegExp(
  `\\b((?:password|passwd|pwd|sslpassword|oauth_client_secret)${PARAM_VALUE}`,
  "gi",
);

function urlPassword(connection: string): string | undefined {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(connection);
  if (scheme === null) return undefined;
  const rest = connection.slice(scheme[0].length).split(/[?#]/)[0] ?? "";
  const at = rest.lastIndexOf("@");
  if (at < 0) return undefined;
  const colon = rest.slice(0, at).indexOf(":");
  return colon < 0 ? undefined : rest.slice(colon + 1, at);
}

function hasPassword(connection: string): boolean {
  if ((urlPassword(connection) ?? "") !== "") return true;
  return [...connection.matchAll(PASSWORD_PARAM)].some((m) => !/^(''|"")?$/.test(m[2] ?? ""));
}

const LIBPQ_NEXT_KEYWORD = new RegExp(
  `^(?:\\s*$|\\s+(?:${[
    "host",
    "hostaddr",
    "port",
    "dbname",
    "user",
    "password",
    "passfile",
    "require_auth",
    "channel_binding",
    "connect_timeout",
    "client_encoding",
    "options",
    "application_name",
    "fallback_application_name",
    "keepalives",
    "keepalives_idle",
    "keepalives_interval",
    "keepalives_count",
    "tcp_user_timeout",
    "replication",
    "gssencmode",
    "sslmode",
    "requiressl",
    "sslnegotiation",
    "sslcompression",
    "sslcert",
    "sslkey",
    "sslkeylogfile",
    "sslpassword",
    "sslcertmode",
    "sslrootcert",
    "sslcrl",
    "sslcrldir",
    "sslsni",
    "requirepeer",
    "ssl_min_protocol_version",
    "ssl_max_protocol_version",
    "min_protocol_version",
    "max_protocol_version",
    "krbsrvname",
    "gsslib",
    "gssdelegation",
    "service",
    "target_session_attrs",
    "load_balance_hosts",
    "oauth_issuer",
    "oauth_client_id",
    "oauth_client_secret",
    "oauth_scope",
  ].join("|")})\\s*=)`,
);

/**
 * The secret parts of a connection string: the whole string and any password in it, as the driver of
 * the source type reads it.
 */
export function secretsOf(connection: string, type: DatabaseSource["type"]): string[] {
  if (type === undefined) throw new TypeError("secretsOf needs the database source type");
  const out = new Set<string>([connection]);
  const raw = urlPassword(connection);
  if (raw !== undefined) {
    out.add(raw);
    for (const piece of raw.split(/[@/]/)) if (piece.length >= 4) out.add(piece);
  }
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(connection);
  const userinfo = /^([^@/]*)@/.exec(connection.slice(scheme?.[0].length ?? 0))?.[1];
  if (scheme !== null && userinfo !== undefined && userinfo.includes(":")) {
    const libpqPassword = userinfo.slice(userinfo.indexOf(":") + 1);
    out.add(libpqPassword);
    try {
      out.add(decodeURIComponent(libpqPassword));
    } catch {}
  }
  try {
    const url = new URL(connection);
    if (url.password !== "") {
      out.add(url.password);
      out.add(decodeURIComponent(url.password));
    }
    for (const [key, param] of url.searchParams)
      if (SECRET_QUERY_KEYS.has(key.toLowerCase())) out.add(param);
  } catch {}
  for (const pair of (/\?([^#]*)/.exec(connection)?.[1] ?? "").split("&")) {
    const equals = pair.indexOf("=");
    let key = pair.slice(0, Math.max(equals, 0));
    try {
      key = decodeURIComponent(key);
    } catch {}
    if (!SECRET_QUERY_KEYS.has(key.toLowerCase())) continue;
    const value = pair.slice(equals + 1);
    out.add(value);
    try {
      out.add(decodeURIComponent(value));
    } catch {}
  }
  const semicolonValues = new Map<number, string>();
  for (const match of connection.matchAll(
    /(?:^|;)\s*(?:password|pwd)\s*=\s*(\{(?:[^}]|\}\})*\}|'(?:[^']|'')*'|"(?:[^"]|"")*"|[^;]*)/gi,
  )) {
    const raw = match[1] ?? "";
    const value = raw.trim();
    out.add(value);
    semicolonValues.set(match.index + match[0].length - raw.length, value);
    if (value.startsWith("{")) out.add(value.slice(1, -1).replaceAll("}}", "}"));
    const q = value[0];
    if ((q === "'" || q === '"') && value.length > 1 && value.endsWith(q)) {
      out.add(value.slice(1, -1).replaceAll(q + q, q));
    }
  }
  const semicolonDelimited = type === "sqlserver";
  for (const match of connection.matchAll(SECRET_PARAM)) {
    const value = match[2] ?? "";
    const whole = semicolonValues.get((match.index ?? 0) + (match[1] ?? "").length);
    const firstWordOfSpacedPassword =
      whole !== undefined &&
      whole !== value &&
      whole.startsWith(value) &&
      !/\s[A-Za-z_][\w.-]*\s*=/.test(whole);
    if (firstWordOfSpacedPassword) continue;
    out.add(value);
    const quoted = /^(['"]).*\1$/s.test(value);
    const semicolonEntry =
      semicolonDelimited && whole !== undefined && !/\s[A-Za-z_][\w.-]*\s*=/.test(whole);
    if (semicolonEntry) continue;
    out.add((quoted ? value.slice(1, -1) : value).replace(/\\(.)/g, "$1"));
    if (type !== "postgres") continue;
    const start = (match.index ?? 0) + (match[1] ?? "").length;
    const malformedForLibpq =
      value.startsWith('"') || !LIBPQ_NEXT_KEYWORD.test(connection.slice(start + value.length));
    if (malformedForLibpq)
      for (const word of connection.slice(start).split(/[\s="]+/)) out.add(word);
  }
  return [...out].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
}

/**
 * Replaces the connection string and every password in a message with "***", reading the connection
 * string as the driver of the given source type does.
 */
export function redact(
  message: string,
  connection: string | undefined,
  type: DatabaseSource["type"],
): string {
  if (type === undefined) throw new TypeError("redact needs the database source type");
  let out = message;
  if (connection !== undefined) {
    for (const secret of secretsOf(connection, type)) out = out.split(secret).join("***");
  }
  return out.replace(/(\w+:\/\/[^:/@\s]*:)[^\s"']*@/g, "$1***@").replace(SECRET_PARAM, "$1***");
}

/**
 * The parameters of a key=value connection string as the drivers read them: a value may be quoted
 * with backslash escapes, and a repeated key keeps its last value.
 */
function keywordParameters(connection: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of connection.matchAll(
    /([A-Za-z_][\w.-]*)\s*=\s*('((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\S*)/g,
  )) {
    const value = m[3] ?? m[4] ?? m[2] ?? "";
    out.set((m[1] ?? "").toLowerCase(), value.replace(/\\(.)/g, "$1"));
  }
  return out;
}

/**
 * libpq and DuckDB's mysql extension read PG* and MYSQL_* variables from the process for anything
 * the connection string leaves out, a user, a password or a service file among them; only the
 * named variable may say where to connect and as whom.
 */
function clearAmbientVariables(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(PG[A-Z]|MYSQL_)/.test(key)) delete process.env[key];
  }
}

/**
 * The one statement of a source's query without a final ';' and the comments around it, read with
 * the engine's lexical rules, so it can be wrapped as a subquery; undefined when the query holds
 * more than one statement, null when it holds a MySQL executable comment or optimizer hint. A MySQL
 * string reads a backslash as an escape unless the session's sql_mode holds NO_BACKSLASH_ESCAPES.
 */
export function singleStatement(
  type: DatabaseSource["type"],
  query: string,
  backslashEscapes = true,
): string | undefined | null {
  const mysql = type === "mysql";
  const pg = type === "postgres";
  const bq = type === "bigquery";
  const ch = type === "posthog";
  const sf = type === "snowflake";
  let begin = 0;
  let end = 0;
  let semicolon: number | undefined;
  let i = 0;
  const quoted = (close: string, backslash: boolean) => {
    i++;
    while (i < query.length) {
      const c = query[i];
      if (backslash && c === "\\") i += 2;
      else if (c === close && query[i + 1] === close) i += 2;
      else if (c === close) return void i++;
      else i++;
    }
  };
  while (i < query.length) {
    const c = query[i] as string;
    const next = query[i + 1];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (
      (c === "-" && next === "-" && (!mysql || /\s|^$/.test(query[i + 2] ?? ""))) ||
      ((mysql || bq) && c === "#") ||
      (sf && c === "/" && next === "/")
    ) {
      const newline = query.slice(i).search(mysql ? /\n/ : /[\r\n]/);
      i = newline === -1 ? query.length : i + newline + 1;
      continue;
    }
    if (mysql && c === "/" && next === "*" && /^(!|\+|M!)/.test(query.slice(i + 2, i + 4))) {
      return null;
    }
    if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < query.length && depth > 0) {
        if (!mysql && !bq && !ch && !sf && query.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (query.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
      continue;
    }
    if (type === "sqlserver" && c === ";" && end === 0) {
      begin = ++i;
      continue;
    }
    if (semicolon !== undefined) return undefined;
    const start = i;
    const tag = pg
      ? (/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(query.slice(i))?.[0] ?? null)
      : sf && query.startsWith("$$", i)
        ? "$$"
        : null;
    if (c === ";") {
      semicolon = i;
      i++;
      continue;
    }
    if (bq && (c === "'" || c === '"') && query.startsWith(c.repeat(3), i)) {
      i += 3;
      while (i < query.length && !query.startsWith(c.repeat(3), i)) i += query[i] === "\\" ? 2 : 1;
      i = Math.min(query.length, i + 3);
    } else if (c === "'")
      quoted(
        "'",
        (mysql && backslashEscapes) ||
          bq ||
          ch ||
          sf ||
          (pg && /[Ee]/.test(query[i - 1] ?? "") && !/\w/.test(query[i - 2] ?? "")),
      );
    else if (c === '"') quoted('"', (mysql && backslashEscapes) || bq || ch);
    else if ((mysql || bq || ch) && c === "`") quoted("`", bq || ch);
    else if (type === "sqlserver" && c === "[") quoted("]", false);
    else if (tag !== null && !/\w/.test(query[i - 1] ?? "")) {
      const close = query.indexOf(tag, i + tag.length);
      i = close === -1 ? query.length : close + tag.length;
    } else i++;
    end = Math.max(end, i, start + 1);
  }
  return query.slice(begin, end);
}

const oneStatement = (
  name: string,
  source: DatabaseSource,
  query: string,
  backslashEscapes: boolean,
): string => {
  const statement = singleStatement(source.type, query, backslashEscapes);
  if (typeof statement === "string") return statement;
  if (statement === null) {
    throw new DatabaseError(
      "HM2015",
      `the query of database source "${name}" holds a MySQL or MariaDB executable comment or optimizer hint (/*!, /*M! or /*+), which Hatchmark does not read`,
      "write the condition or hint as plain SQL, or remove it",
    );
  }
  throw new DatabaseError(
    "HM2015",
    `the query of database source "${name}" holds more than one statement`,
    "keep one SELECT in query; a final ';' and comments around it are fine",
  );
};

const stringLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;

const backtick = (name: string) => `\`${name.replaceAll("`", "``")}\``;

const URL_FORM = /^[a-z][a-z0-9+.-]*:\/\//i;

const NO_PASSFILE = path.join(tmpdir(), `hatchmark-${randomUUID()}.pgpass`).replaceAll("\\", "/");

/**
 * libpq falls back to ~/.pgpass when the connection string has no password, and a passfile that
 * does not exist turns that off. DuckDB's mysql extension needs an explicit empty password.
 */
export function namedOnly(type: DatabaseSource["type"], connection: string): string {
  if (type === "sqlserver") return connection;
  const missing = !hasPassword(connection);
  if (type === "mysql") {
    if (!missing) return connection;
    if (URL_FORM.test(connection)) {
      return connection.replace(/^([a-z][a-z0-9+.-]*:\/\/[^:@/]*)@/i, "$1:@");
    }
    // DuckDB's mysql extension reads password='' as the two quote characters.
    const empty = connection.replace(/\b(password|passwd|pwd)\s*=\s*''(?=\s|$)/gi, '$1=""');
    const keywords = keywordParameters(empty);
    return ["password", "passwd", "pwd"].some((k) => keywords.has(k))
      ? empty
      : empty + ' password=""';
  }
  if (URL_FORM.test(connection)) {
    const params = `passfile=${encodeURIComponent(NO_PASSFILE)}`;
    return `${connection}${connection.includes("?") ? "&" : "?"}${params}`;
  }
  return `${connection} passfile='${NO_PASSFILE}'`;
}

function sqlserverTokens(statement: string): { text: string; start: number }[] {
  const tokens: { text: string; start: number }[] = [];
  const wordChar = /[\p{L}\p{N}_@#$]/u;
  let i = 0;
  while (i < statement.length) {
    const c = statement[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (statement.startsWith("--", i)) {
      const newline = statement.slice(i).search(/[\r\n]/);
      i = newline === -1 ? statement.length : i + newline + 1;
      continue;
    }
    if (statement.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (i < statement.length && depth > 0) {
        if (statement.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (statement.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
      continue;
    }
    const start = i;
    const close = c === "[" ? "]" : c === "'" || c === '"' ? c : undefined;
    if (close !== undefined) {
      i++;
      while (i < statement.length) {
        if (statement[i] === close && statement[i + 1] === close) i += 2;
        else if (statement[i++] === close) break;
      }
    } else if (wordChar.test(c)) {
      while (i < statement.length && wordChar.test(statement[i] as string)) i++;
    } else i++;
    tokens.push({ text: statement.slice(start, i), start });
  }
  return tokens;
}

/**
 * The CTEs and the final query of a SQL Server statement that starts with WITH, so the final query
 * can be wrapped while the CTEs stay in front: T-SQL refuses a WITH inside a derived table.
 */
function splitCtes(statement: string): { ctes: string; main: string } | undefined {
  const tokens = sqlserverTokens(statement);
  const is = (k: number, text: string) => tokens[k]?.text.toUpperCase() === text;
  const pastGroup = (from: number): number | undefined => {
    let depth = 0;
    for (let k = from; k < tokens.length; k++) {
      if (is(k, "(")) depth++;
      else if (is(k, ")") && --depth === 0) return k + 1;
    }
    return undefined;
  };
  if (!is(0, "WITH") || tokens[1] === undefined) return undefined;
  let k = 1;
  for (;;) {
    if (!/^[\p{L}_@#["]/u.test(tokens[k]?.text ?? "")) return undefined;
    k++;
    if (is(k, "(")) {
      const next = pastGroup(k);
      if (next === undefined) return undefined;
      k = next;
    }
    if (!is(k, "AS") || !is(k + 1, "(")) return undefined;
    const next = pastGroup(k + 1);
    if (next === undefined) return undefined;
    k = next;
    if (!is(k, ",")) break;
    k++;
  }
  const main = tokens[k];
  const close = tokens[k - 1];
  if (main === undefined || close === undefined) return undefined;
  return {
    ctes: statement.slice(tokens[1].start, close.start + close.text.length),
    main: statement.slice(main.start),
  };
}

/** A trailing OPTION (...) clause of a SQL Server statement, which T-SQL accepts only at its end. */
function splitOption(statement: string): { body: string; option: string } {
  const tokens = sqlserverTokens(statement);
  const last = tokens.at(-1);
  if (last?.text !== ")") return { body: statement, option: "" };
  let depth = 0;
  for (let k = tokens.length - 1; k > 0; k--) {
    const text = tokens[k]?.text;
    if (text === ")") depth++;
    else if (text === "(" && --depth === 0) {
      const keyword = tokens[k - 1] as { text: string; start: number };
      if (keyword.text.toUpperCase() !== "OPTION") break;
      return {
        body: statement.slice(0, keyword.start).trimEnd(),
        option: `\n${statement.slice(keyword.start, last.start + 1)}`,
      };
    }
  }
  return { body: statement, option: "" };
}

/** An alias for the wrapped query that no name in the statement can be. */
function freeAlias(statement: string): string {
  const used = new Set(
    sqlserverTokens(statement).map(({ text }) =>
      text.replace(/^\[(.*)\]$|^"(.*)"$/s, "$1$2").toLowerCase(),
    ),
  );
  let alias = "hm_q";
  for (let n = 1; used.has(alias); n++) alias = `hm_q${n}`;
  return alias;
}

/**
 * A SQL Server statement as the derived table of `select`: CTEs stay in front, a trailing OPTION
 * clause moves to the end, and the alias is a name the statement does not use.
 */
export function sqlserverQuery(statement: string, select: string): string {
  const { body, option } = splitOption(statement);
  const alias = freeAlias(statement);
  const split = splitCtes(body);
  return split === undefined
    ? `${select} FROM (\n${body}\n) AS ${alias}${option}`
    : `WITH ${split.ctes},\n${alias} AS (\n${split.main}\n)\n${select} FROM ${alias}${option}`;
}

interface Relation {
  sql: string;
  statement?: string;
  schema?: string;
  table?: string;
  declared?: Map<string, { type: string; collation: string | null }>;
}

const googleString = (text: string) =>
  `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n")}'`;

const googleName = (name: string) => `\`${name.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;

async function bigqueryRelation(
  connection: DuckDBConnection,
  name: string,
  source: Extract<DatabaseSource, { type: "bigquery" }>,
): Promise<Relation> {
  if (source.query !== undefined) {
    const statement = oneStatement(name, source, source.query, true);
    return { sql: `bigquery_query('hm_db', ${stringLiteral(statement)})`, statement };
  }
  const written = source.table ?? "";
  const dot = written.indexOf(".");
  const schema = written.slice(0, dot);
  const table = written.slice(dot + 1);
  const dataset = `${googleName(source.project)}.${googleName(schema)}`;
  const inner = `SELECT t.table_type, c.column_name, c.data_type, c.collation_name FROM ${dataset}.INFORMATION_SCHEMA.TABLES AS t LEFT JOIN ${dataset}.INFORMATION_SCHEMA.COLUMNS AS c ON c.table_name = t.table_name WHERE t.table_name = ${googleString(table)} ORDER BY c.ordinal_position`;
  let rows: DuckDBValue[][];
  try {
    rows = (
      await connection.runAndReadAll(
        `SELECT * FROM bigquery_query('hm_db', ${stringLiteral(inner)})`,
      )
    ).getRows();
  } catch (error) {
    if (/Not found: Dataset|BigQuery Permission Denied/.test(message(error))) {
      throw missingTable(name, written);
    }
    throw error;
  }
  if (rows.length === 0) throw missingTable(name, written);
  const declared = new Map<string, { type: string; collation: string | null }>();
  for (const row of rows) {
    if (typeof row[1] !== "string") continue;
    const collation =
      typeof row[3] === "string" && row[3] !== "NULL" && row[3] !== "" ? row[3] : null;
    declared.set(row[1], { type: String(row[2]).toUpperCase(), collation });
  }
  const base = String(rows[0]?.[0]) === "BASE TABLE";
  const statement = base ? undefined : `SELECT * FROM ${dataset}.${googleName(table)}`;
  return {
    sql:
      statement === undefined
        ? `hm_db.${quote(schema)}.${quote(table)}`
        : `bigquery_query('hm_db', ${stringLiteral(statement)})`,
    ...(statement !== undefined ? { statement } : {}),
    schema,
    table,
    declared,
  };
}

const missingTable = (name: string, table: string) =>
  new DatabaseError(
    "HM2042",
    `table "${table}" of database source "${name}" is not in the database`,
    "check the table name and its schema, and that the database user may read it",
  );

async function relationOf(
  connection: DuckDBConnection,
  name: string,
  source: DatabaseSource,
): Promise<Relation> {
  if (source.type === "posthog") return { sql: POSTHOG_TABLE, statement: source.query };
  if (source.type === "stripe") {
    return {
      sql: STRIPE_TABLE,
      ...(source.query !== undefined ? { statement: source.query } : {}),
    };
  }
  if (source.type === "snowflake") {
    return {
      sql: SNOWFLAKE_TABLE,
      ...(source.query !== undefined ? { statement: source.query } : {}),
    };
  }
  if (source.type === "bigquery") return bigqueryRelation(connection, name, source);
  if (source.query !== undefined) {
    if (source.type === "sqlserver") {
      const statement = oneStatement(name, source, source.query, false);
      let depth = 0;
      for (const { text } of sqlserverTokens(statement)) {
        depth += text === "(" ? 1 : text === ")" ? -1 : 0;
        if (depth < 0) break;
      }
      if (depth !== 0) {
        throw new DatabaseError(
          "HM2051",
          `the query of database source "${name}" does not pair its parentheses`,
          "close every ( that the query opens, and open every ) it closes",
        );
      }
      return {
        sql: `mssql_scan('hm_db', ${stringLiteral(sqlserverQuery(statement, "SELECT *"))})`,
        statement,
      };
    }
    if (source.type === "postgres") {
      const statement = oneStatement(name, source, source.query, true);
      return { sql: `postgres_query('hm_db', ${stringLiteral(statement)})`, statement };
    }
    const mode = await connection.runAndReadAll(
      "SELECT * FROM mysql_query('hm_db', 'SELECT CAST(@@SESSION.sql_mode AS CHAR)')",
    );
    const escapes = !/(^|,)NO_BACKSLASH_ESCAPES(,|$)/i.test(String(mode.getRows()[0]?.[0] ?? ""));
    const statement = oneStatement(name, source, source.query, escapes);
    return { sql: `mysql_query('hm_db', ${stringLiteral(statement)})`, statement };
  }
  const parts = (source.table ?? "").split(".");
  const table = parts.at(-1) ?? "";
  let schema = parts.length > 1 ? parts[0] : undefined;
  if (schema === undefined && source.type === "postgres") {
    const inner = `SELECT n.nspname::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(quote_ident(${stringLiteral(table)}))`;
    const found = (
      await connection.runAndReadAll(
        `SELECT * FROM postgres_query('hm_db', ${stringLiteral(inner)})`,
      )
    ).getRows()[0]?.[0];
    if (typeof found !== "string") throw missingTable(name, source.table ?? table);
    schema = found;
  }
  if (schema === undefined && source.type === "sqlserver") {
    const inner = `SELECT OBJECT_SCHEMA_NAME(OBJECT_ID(QUOTENAME(N${stringLiteral(table)})))`;
    const found = (
      await connection.runAndReadAll(`SELECT * FROM mssql_scan('hm_db', ${stringLiteral(inner)})`)
    ).getRows()[0]?.[0];
    if (typeof found !== "string") throw missingTable(name, source.table ?? table);
    schema = found;
  }
  return {
    sql: ["hm_db", ...(schema !== undefined ? [schema] : []), table]
      .map((p, i) => (i === 0 ? p : quote(p)))
      .join("."),
    ...(schema !== undefined ? { schema } : {}),
    table,
  };
}

function catalogQuery(source: DatabaseSource, relation: Relation): string | undefined {
  if (relation.table === undefined || source.type === "bigquery" || source.type === "snowflake") {
    return undefined;
  }
  const table = stringLiteral(relation.table);
  const schema = relation.schema !== undefined ? stringLiteral(relation.schema) : undefined;
  if (source.type === "postgres") {
    const inner = `SELECT column_name::text, CASE WHEN data_type = 'ARRAY' AND udt_name = '_char' THEN '"char"[]' ELSE data_type::text END, numeric_precision::int FROM information_schema.columns WHERE table_name = ${table} AND table_schema = ${schema ?? "current_schema()"}`;
    return `SELECT * FROM postgres_query('hm_db', ${stringLiteral(inner)})`;
  }
  if (source.type === "sqlserver") {
    const inner = `SELECT CAST(COLUMN_NAME AS nvarchar(128)), CAST(DATA_TYPE AS nvarchar(128)), CAST(NUMERIC_PRECISION AS int) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = N${table} AND TABLE_SCHEMA = ${schema === undefined ? "SCHEMA_NAME()" : `N${schema}`}`;
    return `SELECT * FROM mssql_scan('hm_db', ${stringLiteral(inner)})`;
  }
  const inner = `SELECT CAST(column_name AS CHAR), CAST(data_type AS CHAR), CAST(numeric_precision AS SIGNED) FROM information_schema.columns WHERE table_name = ${table} AND table_schema = ${schema ?? "DATABASE()"}`;
  return `SELECT * FROM mysql_query('hm_db', ${stringLiteral(inner)})`;
}

function primaryKeyQuery(source: DatabaseSource, relation: Relation): string | undefined {
  if (relation.table === undefined || source.type === "bigquery" || source.type === "snowflake") {
    return undefined;
  }
  const table = stringLiteral(relation.table);
  const schema = relation.schema !== undefined ? stringLiteral(relation.schema) : undefined;
  if (source.type === "postgres") {
    const inner = `SELECT a.attname::text FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indisprimary AND i.indrelid = to_regclass(quote_ident(${schema ?? "current_schema()"}) || '.' || quote_ident(${table})) ORDER BY array_position(i.indkey::int2[], a.attnum)`;
    return `SELECT * FROM postgres_query('hm_db', ${stringLiteral(inner)})`;
  }
  if (source.type === "sqlserver") {
    const inner = `SELECT CAST(k.COLUMN_NAME AS nvarchar(128)) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS c JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k ON k.CONSTRAINT_NAME = c.CONSTRAINT_NAME AND k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA WHERE c.CONSTRAINT_TYPE = 'PRIMARY KEY' AND c.TABLE_NAME = N${table} AND c.TABLE_SCHEMA = ${schema === undefined ? "SCHEMA_NAME()" : `N${schema}`} ORDER BY k.ORDINAL_POSITION`;
    return `SELECT * FROM mssql_scan('hm_db', ${stringLiteral(inner)})`;
  }
  const inner = `SELECT CAST(column_name AS CHAR) FROM information_schema.key_column_usage WHERE constraint_name = 'PRIMARY' AND table_name = ${table} AND table_schema = ${schema ?? "DATABASE()"} ORDER BY ordinal_position`;
  return `SELECT * FROM mysql_query('hm_db', ${stringLiteral(inner)})`;
}

const CONNECTION_EXAMPLES: Record<DatabaseSource["type"], string> = {
  postgres: "the connection string, such as postgresql://user:password@host:5432/db",
  mysql:
    "the connection string, such as host=db.example.com user=reader password=... database=shop",
  sqlserver:
    "the connection string, such as Server=db.example.com,1433;Database=shop;User Id=reader;Password=...;Encrypt=yes",
  bigquery: "the path of a service account key file, such as /etc/hatchmark/bigquery.json",
  snowflake: "the path of a PEM private key or JSON credential file, or its contents",
  posthog: "a PostHog personal API key with the Query Read scope",
  stripe: "a Stripe restricted API key with read access, such as rk_live_...",
};

interface Credential {
  secretParams: string;
  hidden: string[];
}

/**
 * The BigQuery credential in a source's variable: a credential JSON, the path of a file holding
 * one, or an OAuth access token. Only this credential is used: the DuckDB secret is named on
 * ATTACH, so the extension never looks for Application Default Credentials.
 */
async function bigqueryCredential(
  name: string,
  variable: string,
  value: string,
): Promise<Credential> {
  const text = value
    .trim()
    .replace(/^(['"])([\s\S]*)\1$/, "$2")
    .trim();
  const refuse = (detail: string, help: string): never => {
    throw new DatabaseError(
      "HM2041",
      `the BigQuery credential in ${variable} for database source "${name}" ${detail}`,
      help,
    );
  };
  const KINDS =
    "a service account key, an external account (workload identity federation) or an authorized user file";
  const forms = `set ${variable} to the absolute path of ${KINDS}, to its JSON, or to an OAuth access token`;
  if (text === "") refuse("is empty", forms);
  let json = text;
  if (!text.startsWith("{")) {
    if (/[\r\n]|-----BEGIN/.test(text)) {
      refuse("is neither JSON, a file path nor an access token", forms);
    }
    if (!/[\\/]/.test(text) && !/\.json$/i.test(text)) {
      return { secretParams: `ACCESS_TOKEN ${stringLiteral(text)}`, hidden: [text] };
    }
    const file = await readFile(text, "utf8").catch(() => undefined);
    if (file === undefined) {
      refuse("names a file that cannot be read", forms);
    }
    json = (file as string).trim();
  }
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(json) as unknown;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    refuse("is not valid JSON", `use ${KINDS} as Google Cloud writes it`);
  }
  const secrets = [
    parsed.private_key,
    parsed.private_key_id,
    parsed.refresh_token,
    parsed.client_secret,
    JSON.stringify((parsed.credential_source as { headers?: unknown } | undefined)?.headers ?? ""),
  ].filter((v): v is string => typeof v === "string" && v.length >= 4);
  const pieces = secrets.flatMap((s) => s.split(/\r?\n|\\n|[{}":,]/)).filter((p) => p.length >= 16);
  const hidden = [value, json, ...secrets, ...pieces];
  const field = (key: string) => (typeof parsed[key] === "string" ? (parsed[key] as string) : "");
  const needs = (kind: string, keys: string[]) => {
    const missing = keys.filter((k) =>
      k === "credential_source"
        ? typeof parsed[k] !== "object" || parsed[k] === null
        : field(k) === "",
    );
    if (missing.length > 0) {
      refuse(
        `is a ${kind} credential without ${missing.join(", ")}`,
        `use ${KINDS} as Google Cloud writes it`,
      );
    }
  };
  if (parsed.type === "service_account") needs("service_account", ["private_key", "client_email"]);
  if (parsed.type === "external_account") {
    needs("external_account", ["audience", "subject_token_type", "token_url", "credential_source"]);
  }
  if (parsed.type === "authorized_user") {
    needs("authorized_user", ["refresh_token", "client_id", "client_secret"]);
  }
  switch (parsed.type) {
    case "service_account":
      return { secretParams: `SERVICE_ACCOUNT_JSON ${stringLiteral(json)}`, hidden };
    case "external_account":
      return { secretParams: `EXTERNAL_ACCOUNT_JSON ${stringLiteral(json)}`, hidden };
    case "authorized_user":
      return {
        secretParams: [
          `REFRESH_TOKEN ${stringLiteral(field("refresh_token"))}`,
          `CLIENT_ID ${stringLiteral(field("client_id"))}`,
          `CLIENT_SECRET ${stringLiteral(field("client_secret"))}`,
          ...(field("token_uri") !== "" ? [`TOKEN_URI ${stringLiteral(field("token_uri"))}`] : []),
        ].join(", "),
        hidden,
      };
    default:
      return refuse("has a type that Hatchmark does not read", `use ${KINDS}`);
  }
}

function bigqueryReason(text: string): string {
  const details = /Error details from BigQuery API:\s*([\s\S]*?)(?:\n\s*\n|$)/.exec(text)?.[1];
  const reason = (details ?? text.split(/\n\s*\n/)[0] ?? text)
    .replace(/^(Binder|IO|Permission|Catalog|Invalid Input) Error: /, "")
    .replace(/^BigQuery read-only query validation failed: /, "")
    .replace(/^(Permanent error, with a last message of|Error in non-idempotent operation:) /, "")
    .trim();
  return reason.replace(/\s*\n\s*/g, " ");
}

function bigqueryFailure(
  name: string,
  source: Extract<DatabaseSource, { type: "bigquery" }>,
  text: string,
  fail: (code: DatabaseCode, text: string, help?: string) => never,
): void {
  const reason = bigqueryReason(text);
  if (/BigQuery Authentication Failed|ProjectId must be non-empty/.test(text)) {
    fail(
      "HM2041",
      `BigQuery refused the credential in ${source.env} for source "${name}": ${reason}`,
      "an access token lasts about an hour; set the variable to a key or credential file for builds that run unattended",
    );
  }
  if (/BigQuery Permission Denied|Access Denied|billingNotEnabled/.test(text)) {
    fail(
      "HM2041",
      `BigQuery refused access for source "${name}" in project ${source.project}: ${reason}`,
      "give the credential's account BigQuery Job User and Read Session User on the project and Data Viewer on the datasets it reads",
    );
  }
  if (/Only SELECT queries are allowed/.test(text)) {
    fail(
      "HM2015",
      `the query of database source "${name}" is not a SELECT: ${reason}`,
      "keep one SELECT in query; Hatchmark reads BigQuery read-only",
    );
  }
  if (
    source.query !== undefined &&
    /read-only query validation failed|Not found:|Syntax error/.test(text)
  ) {
    fail(
      "HM2051",
      `the query of database source "${name}" fails in BigQuery: ${reason}`,
      `run the query in BigQuery to fix it; tables without a project are read from ${source.project}`,
    );
  }
}

const TEXT_TYPES = /^(UUID|JSON|TIME|TIME WITH TIME ZONE|TIMETZ|BIT|ENUM\(.*\))$/;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

class DeadlockVictim extends DatabaseError {}

/**
 * SQL Server error 1205, read from the error header the mssql extension writes before any
 * context is added or a secret redacted: the server rolled the session's transaction back to
 * break a deadlock and asks for a rerun.
 */
const isDeadlockVictim = (text: string) =>
  /^(?:[A-Za-z ]+ Error: )?SQL Server error \[1205, /.test(text);

/**
 * Opens one DuckDB session on the source's database. Connection problems become HM2040, HM2041
 * and HM2044, a missing table HM2042, anything else HM2015; every message is redacted. A SQL
 * Server deadlock victim reruns `use` on a new session, up to DEADLOCK_ATTEMPTS times in all.
 * After ATTACH the session turns off extension autoinstall, autoload and community extensions and
 * locks its configuration. Except for BigQuery it also turns external access off, so `use` reads
 * no local file, loads no extension, and writes no file except the one `output` names. A BigQuery
 * session keeps external access on, and turns the local file system off unless it writes `output`.
 */
async function withDatabase<T>(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  source: DatabaseSource,
  use: (connection: DuckDBConnection) => Promise<T>,
  rows = true,
  output?: () => string,
  projection?: Projection,
  state?: string,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await openDatabase(env, name, source, use, rows, output, projection, state);
    } catch (error) {
      if (!(error instanceof DeadlockVictim) || attempt === DEADLOCK_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt * (1 + Math.random())));
    }
  }
}

async function openDatabase<T>(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  source: DatabaseSource,
  use: (connection: DuckDBConnection) => Promise<T>,
  rows: boolean,
  output: (() => string) | undefined,
  projection: Projection | undefined,
  state: string | undefined,
): Promise<T> {
  const secret = env[source.env];
  if (secret === undefined || secret === "") {
    throw new DatabaseError(
      "HM2040",
      `the environment variable ${source.env} for database source "${name}" is not set`,
      `set ${source.env} to ${CONNECTION_EXAMPLES[source.type]}`,
    );
  }
  const writable = output?.();
  if (source.type === "posthog") return withPosthog(env, name, source, secret, use, rows);
  if (source.type === "stripe") {
    if (state === undefined) throw new TypeError("a stripe source needs the state directory");
    return withStripe(env, name, source, secret, use, rows, state, writable);
  }
  if (source.type === "snowflake") {
    return withSnowflake(env, name, source, secret, use, rows, projection);
  }
  if (source.type === "postgres" && keywordParameters(secret).has("service")) {
    throw new DatabaseError(
      "HM2041",
      `the connection string in ${source.env} for database source "${name}" names a service`,
      "put the host, port, database, user and password in the variable itself; Hatchmark reads no service file",
    );
  }
  if (/[@/]/.test(urlPassword(secret) ?? "")) {
    throw new DatabaseError(
      "HM2041",
      `the connection string in ${source.env} for database source "${name}" has an unencoded "@" or "/" in its password`,
      "percent-encode them in the password: @ as %40 and / as %2F",
    );
  }
  const credential =
    source.type === "bigquery" ? await bigqueryCredential(name, source.env, secret) : undefined;
  const clean = (text: string) => {
    let out = redact(text, secret, source.type);
    for (const hidden of credential?.hidden ?? []) {
      if (hidden.length >= 4) out = out.split(hidden).join("***");
    }
    return out;
  };
  const fail = (code: DatabaseCode, text: string, help?: string): never => {
    throw new DatabaseError(code, clean(text).trim(), help);
  };
  clearAmbientVariables();
  const network = networkSettings(env);
  const extension = source.type === "sqlserver" ? "mssql" : source.type;
  const community = source.type === "sqlserver" || source.type === "bigquery";
  const instance = await DuckDBInstance.create(
    ":memory:",
    source.type === "bigquery" ? { allow_persistent_secrets: "false" } : undefined,
  );
  const connection = await instance.connect();
  try {
    await connection.run("SET TimeZone = 'UTC'");
    try {
      await installExtension(connection, extension, network, community);
    } catch (error) {
      fail(
        "HM2044",
        `cannot load DuckDB's ${extension} extension for source "${name}": ${message(error)}`,
        `DuckDB downloads the ${extension} extension once from ${community ? "community-extensions.duckdb.org" : "extensions.duckdb.org"}; let this machine reach it`,
      );
    }
    if (source.type === "sqlserver") await connection.run("SET mssql_remote_pushdown = false");
    if (source.type === "mysql") await connection.run("SET mysql_session_time_zone = '+00:00'");
    if (source.type === "bigquery") {
      await connection.run("SET bq_experimental_filter_pushdown = false");
      if (source.location !== undefined) {
        await connection.run(`SET bq_default_location = ${stringLiteral(source.location)}`);
      }
      try {
        await connection.run(
          `CREATE SECRET hm_bq (TYPE bigquery, SCOPE ${stringLiteral(`bq://${source.project}`)}, ${credential?.secretParams})`,
        );
      } catch (error) {
        fail(
          "HM2041",
          `the BigQuery credential in ${source.env} for database source "${name}" is refused: ${message(error)}`,
          "use a service account key, an external account or an authorized user file as Google Cloud writes it, or an OAuth access token",
        );
      }
    }
    const attach =
      source.type === "bigquery"
        ? `ATTACH ${stringLiteral(`project=${source.project}`)} AS hm_db (TYPE bigquery, READ_ONLY, SECRET hm_bq)`
        : `ATTACH ${stringLiteral(namedOnly(source.type, secret))} AS hm_db (TYPE ${extension}, READ_ONLY)`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        connection.interrupt();
        reject(new Error(`no answer within ${CONNECT_TIMEOUT_MS / 1000} s`));
      }, CONNECT_TIMEOUT_MS);
    });
    try {
      await Promise.race([connection.run(attach), timeout]);
    } catch (error) {
      if (source.type === "bigquery") {
        fail(
          "HM2041",
          `cannot connect to BigQuery project ${source.project} for source "${name}" (${source.env}): ${message(error)}`,
          "check the credential in the variable, that its account may run jobs in the project, and that this machine can reach googleapis.com",
        );
      }
      fail(
        "HM2041",
        `cannot connect to the ${source.type} database of source "${name}" (${source.env}): ${message(error)}`,
        "check the host, port, user and password in the connection string, and that this machine can reach the database",
      );
    } finally {
      clearTimeout(timer);
    }
    if (writable !== undefined)
      await connection.run(`SET allowed_paths = [${stringLiteral(writable)}]`);
    await connection.run("SET autoinstall_known_extensions = false");
    await connection.run("SET autoload_known_extensions = false");
    await connection.run("SET allow_community_extensions = false");
    // The bigquery extension refuses every scan while enable_external_access is false.
    if (source.type !== "bigquery") await connection.run("SET enable_external_access = false");
    else if (writable === undefined)
      await connection.run("SET disabled_filesystems = 'LocalFileSystem'");
    await connection.run("SET lock_configuration = true");
    if (source.type === "sqlserver") await connection.run("BEGIN TRANSACTION");
    try {
      return await use(connection);
    } catch (error) {
      if (error instanceof DatabaseError)
        throw new DatabaseError(error.code, clean(error.message), error.help);
      const text = message(error);
      if (
        "table" in source &&
        source.table !== undefined &&
        /^Catalog Error: Table with name/.test(text)
      ) {
        throw missingTable(name, source.table);
      }
      if (source.type === "bigquery") bigqueryFailure(name, source, text, fail);
      if (source.type === "sqlserver" && isDeadlockVictim(text)) {
        throw new DeadlockVictim("HM2015", clean(`database source "${name}": ${text}`).trim());
      }
      return fail("HM2015", `database source "${name}": ${text}`);
    } finally {
      if (source.type === "sqlserver") await connection.run("ROLLBACK").catch(() => undefined);
    }
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function withSnowflake<T>(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  source: SnowflakeSource,
  secret: string,
  use: (connection: DuckDBConnection) => Promise<T>,
  rows: boolean,
  projection: Projection | undefined,
): Promise<T> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  let hidden: string[] = [];
  const clean = (text: string) => {
    let out = redact(text, secret, source.type);
    for (const s of hidden) {
      if (s.length >= 4) out = out.split(s).join("***");
    }
    return out.trim();
  };
  try {
    await connection.run("SET TimeZone = 'UTC'");
    const statement =
      source.query !== undefined ? oneStatement(name, source, source.query, true) : undefined;
    const loaded = await loadSnowflake(connection, {
      name,
      source,
      secret,
      env,
      ...(statement !== undefined ? { statement } : {}),
      rows,
      ...(projection !== undefined ? { projection } : {}),
    });
    hidden = loaded.hidden;
    return await use(connection);
  } catch (error) {
    if (error instanceof DatabaseError) {
      throw new DatabaseError(
        error.code,
        clean(error.message),
        error.help === undefined ? undefined : clean(error.help),
      );
    }
    throw new DatabaseError("HM2015", clean(`database source "${name}": ${message(error)}`));
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

/**
 * Runs a PostHog source's query into a table of a new in-memory DuckDB database, for use to read
 * as its relation. Every message is redacted.
 */
async function withPosthog<T>(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  source: PosthogSource,
  secret: string,
  use: (connection: DuckDBConnection) => Promise<T>,
  rows: boolean,
): Promise<T> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run("SET TimeZone = 'UTC'");
    const statement = oneStatement(name, source, source.query, true);
    await loadPosthog(connection, { name, source, key: secret, env, statement, rows });
    return await use(connection);
  } catch (error) {
    if (error instanceof DatabaseError) {
      throw new DatabaseError(
        error.code,
        redact(error.message, secret, source.type).trim(),
        error.help === undefined ? undefined : redact(error.help, secret, source.type).trim(),
      );
    }
    throw new DatabaseError(
      "HM2015",
      redact(`database source "${name}": ${message(error)}`, secret, source.type).trim(),
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

/**
 * Syncs a Stripe source's account into its mirror and reads its table or query into a table of a
 * new in-memory DuckDB database, for use to read as its relation. Every message is redacted.
 */
async function withStripe<T>(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  source: StripeSource,
  secret: string,
  use: (connection: DuckDBConnection) => Promise<T>,
  rows: boolean,
  state: string,
  writable: string | undefined,
): Promise<T> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  const scrub = (text: string) => redactStripe(redact(text, secret, source.type), secret).trim();
  try {
    await connection.run("SET TimeZone = 'UTC'");
    const statement =
      source.query === undefined ? undefined : oneStatement(name, source, source.query, false);
    await loadStripe(connection, {
      name,
      source,
      key: secret,
      env,
      state,
      rows,
      statement,
      ...(writable !== undefined ? { writable } : {}),
    });
    return await use(connection);
  } catch (error) {
    if (error instanceof DatabaseError) {
      throw new DatabaseError(
        error.code,
        scrub(error.message),
        error.help === undefined ? undefined : scrub(error.help),
      );
    }
    throw new DatabaseError("HM2015", scrub(`database source "${name}": ${message(error)}`));
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

interface Described {
  columns: { name: string; type: string }[];
  decimals: string[];
  texts: string[];
  ambiguous: string[];
  chars: string[];
  padded: string[];
  relation: Relation;
  select: (only?: readonly string[]) => string;
}

async function describeRemote(
  connection: DuckDBConnection,
  sourceName: string,
  source: DatabaseSource,
): Promise<Described> {
  let relation = await relationOf(connection, sourceName, source);
  const serverTypes = new Map<string, string>();
  if (source.type === "sqlserver" && relation.statement !== undefined) {
    const probe = `SELECT CAST(name AS nvarchar(128)), CAST(system_type_name AS nvarchar(256)), CAST(error_message AS nvarchar(4000)) FROM sys.dm_exec_describe_first_result_set(${DIALECTS.sqlserver.text(sqlserverQuery(relation.statement, "SELECT *"))}, NULL, 0)`;
    const rows = (
      await connection.runAndReadAll(`SELECT * FROM mssql_scan('hm_db', ${stringLiteral(probe)})`)
    ).getRows();
    const failure = rows.find((row) => row[2] !== null)?.[2];
    if (failure !== undefined) {
      throw new DatabaseError(
        "HM2051",
        `the query of database source "${sourceName}" fails in SQL Server: ${String(failure)}`,
        "run the query in SQL Server to fix it. Hatchmark reads it as SELECT * FROM (<query>), so it must be one SELECT, after WITH if it has CTEs and before OPTION if it has hints, and cannot end in ORDER BY without TOP or OFFSET",
      );
    }
    for (const row of rows) serverTypes.set(String(row[0]), String(row[1]).toLowerCase());
  }
  const read = (await connection.runAndReadAll(`DESCRIBE SELECT * FROM ${relation.sql}`))
    .getRows()
    .map((row) => ({ name: String(row[0]), type: String(row[1]) }));
  if (source.type === "sqlserver" && relation.statement !== undefined) {
    const quoted = DIALECTS.sqlserver.quote;
    const columns = read.map(({ name, type }) => {
      const column = quoted(name);
      if (/^n?char\(/.test(serverTypes.get(name) ?? ""))
        return `RTRIM(CAST(${column} AS nvarchar(max))) AS ${column}`;
      return type === "VARCHAR" ? `CAST(${column} AS nvarchar(max)) AS ${column}` : column;
    });
    const inner = sqlserverQuery(relation.statement, `SELECT ${columns.join(", ")}`);
    relation = { ...relation, sql: `mssql_scan('hm_db', ${stringLiteral(inner)})` };
  }
  const remote = new Map<string, string>();
  for (const [column, { type }] of relation.declared ?? []) remote.set(column, type.toLowerCase());
  const catalog = catalogQuery(source, relation);
  if (catalog !== undefined) {
    for (const row of (await connection.runAndReadAll(catalog)).getRows()) {
      remote.set(String(row[0]), String(row[1]).toLowerCase());
    }
  }
  const keyQuery = primaryKeyQuery(source, relation);
  const primary =
    keyQuery === undefined
      ? []
      : (await connection.runAndReadAll(keyQuery)).getRows().map((row) => String(row[0]));
  const decimals: string[] = [];
  const texts: string[] = [];
  const ambiguous: string[] = [];
  const chars: string[] = [];
  const padded: string[] = [];
  const resultTypes = await postgresResultTypes(connection, source, relation, read);
  const columns: { name: string; type: string }[] = [];
  const select: string[] = [];
  for (const { name, type } of read) {
    const declared = remote.get(name);
    const column = quote(name);
    const at = `column "${name}" of database source "${sourceName}"`;
    if ((declared === "numeric" || declared === "decimal") && type === "DOUBLE")
      decimals.push(name);
    const decimal = /^DECIMAL\((\d+),(\d+)\)$/.exec(type);
    const width = Number(decimal?.[1]);
    const scale = Number(decimal?.[2]);
    if (decimal !== null && scale > 38) {
      throw new DatabaseError(
        "HM2043",
        scale > 128
          ? `${at} is a numeric with a negative scale, which DuckDB's postgres extension misreads`
          : `${at} is a numeric with scale ${scale}, more than the 38 digits DuckDB keeps`,
        scale > 128
          ? `cast it in the source's query, such as SELECT ${name}::numeric(38,0) AS ${name}`
          : `cast it in the source's query, such as SELECT ${name}::numeric(38,38) AS ${name}, or to a float`,
      );
    }
    if (source.type === "bigquery" && /^(bignumeric|bigdecimal)\b/.test(declared ?? "")) {
      throw new DatabaseError(
        "HM2043",
        `${at} is a BigQuery BIGNUMERIC, with more than the 38 digits DuckDB keeps`,
        `read the table with query: and cast the column, such as SELECT CAST(${name} AS NUMERIC) AS ${name}, or to FLOAT64`,
      );
    }
    if ([declared, resultTypes.get(name)].some((t) => /^"char"(\[\])*$/.test(t ?? "")))
      chars.push(name);
    if (
      source.type === "sqlserver" &&
      (/^n?char$/.test(declared ?? "") || /^n?char\(/.test(serverTypes.get(name) ?? ""))
    )
      padded.push(name);
    if (
      TEXT_TYPES.test(type) ||
      /^MSSQL_N?VARCHAR\(\d+\)$/.test(type) ||
      /^GEOMETRY\b/.test(type)
    ) {
      if (type.startsWith("MSSQL_")) texts.push(name);
      columns.push({ name, type: "VARCHAR" });
      select.push(`CAST(${column} AS VARCHAR) AS ${column}`);
    } else if (type === "TIMESTAMP_S" || type === "TIMESTAMP_MS") {
      columns.push({ name, type: "TIMESTAMP" });
      select.push(`CAST(${column} AS TIMESTAMP) AS ${column}`);
    } else if (decimal !== null && scale > width) {
      columns.push({ name, type: `DECIMAL(${scale},${scale})` });
      select.push(`CAST(${column} AS DECIMAL(${scale},${scale})) AS ${column}`);
    } else if (
      (source.type === "mysql" || source.type === "bigquery") &&
      declared === "timestamp" &&
      type === "TIMESTAMP"
    ) {
      columns.push({ name, type: "TIMESTAMP WITH TIME ZONE" });
      select.push(`timezone('UTC', ${column}) AS ${column}`);
    } else if (
      source.type === "bigquery" &&
      declared === "datetime" &&
      type === "TIMESTAMP" &&
      (source.timezone ?? "UTC") !== "UTC"
    ) {
      columns.push({ name, type: "TIMESTAMP WITH TIME ZONE" });
      select.push(`${googleInstant(column, source.timezone ?? "UTC")} AS ${column}`);
    } else {
      if (source.type === "mysql" && source.query !== undefined && type === "TIMESTAMP")
        ambiguous.push(name);
      if (source.type === "bigquery" && relation.declared === undefined && type === "TIMESTAMP")
        ambiguous.push(name);
      const collated =
        source.type !== "bigquery" ||
        relation.statement !== undefined ||
        (relation.declared?.get(name)?.collation ?? null) !== null;
      if (
        source.type !== "postgres" &&
        source.type !== "posthog" &&
        source.type !== "snowflake" &&
        source.type !== "stripe" &&
        type === "VARCHAR" &&
        collated
      )
        texts.push(name);
      columns.push({ name, type });
      select.push(column);
    }
  }
  checkAmbiguous(sourceName, source, ambiguous);
  return {
    columns,
    decimals,
    texts,
    ambiguous,
    chars,
    padded,
    relation,
    select: (only?: readonly string[]) => {
      const picked =
        only === undefined ? select : select.filter((_, i) => only.includes(read[i]?.name ?? ""));
      const order =
        primary.length > 0
          ? primary
          : source.type === "snowflake" && only !== undefined
            ? only
            : read.map((c) => c.name);
      return `SELECT ${picked.length > 0 ? picked.join(", ") : "*"} FROM ${relation.sql} AS hm_src ORDER BY ${order.map((n) => `hm_src.${quote(n)} NULLS LAST`).join(", ")}`;
    },
  };
}

// A query's result types are known only to PostgreSQL, so they are read from one row of the query,
// a domain as its base type; a query with no rows has no value DuckDB could misread.
async function postgresResultTypes(
  connection: DuckDBConnection,
  source: DatabaseSource,
  relation: Relation,
  read: { name: string }[],
): Promise<Map<string, string>> {
  if (source.type !== "postgres" || relation.statement === undefined || read.length === 0)
    return new Map();
  const types = read.map(
    ({ name }) =>
      `(WITH RECURSIVE hm_t AS (SELECT oid, typtype, typbasetype FROM pg_catalog.pg_type WHERE oid = pg_typeof(hm_q.${quote(name)}) UNION ALL SELECT t.oid, t.typtype, t.typbasetype FROM pg_catalog.pg_type t JOIN hm_t ON t.oid = hm_t.typbasetype WHERE hm_t.typtype = 'd') SELECT format_type(oid, NULL) FROM hm_t WHERE typtype <> 'd')`,
  );
  const inner = `SELECT ${types.join(", ")} FROM (${relation.statement}) AS hm_q LIMIT 1`;
  const [row] = (
    await connection.runAndReadAll(`SELECT * FROM postgres_query('hm_db', ${stringLiteral(inner)})`)
  ).getRows();
  return new Map(read.map(({ name }, i) => [name, String(row?.[i] ?? "")]));
}

function checkChars(name: string, source: DatabaseSource, chars: readonly string[], use: TextUse) {
  const read = [...use.grouped, ...use.selected, ...use.filters.map((f) => f.column)].map((c) =>
    c.toLowerCase(),
  );
  const column = chars.find((c) => use.sql || read.includes(c.toLowerCase()));
  if (column === undefined) return;
  throw new DatabaseError(
    "HM2043",
    `column "${column}" of database source "${name}" is a PostgreSQL "char", whose space value DuckDB's postgres extension reads as an empty string`,
    source.query !== undefined
      ? `cast it in the query, such as SELECT ${column}::text AS ${column}`
      : `read the table with query: and cast the column, such as SELECT ${column}::text AS ${column}, … FROM ${"table" in source ? source.table : ""}`,
  );
}

/**
 * GoogleSQL's TIMESTAMP(datetime, zone): a repeated wall-clock time takes the earliest instant and a
 * skipped one the offset before the change, where DuckDB's timezone() takes the later offset. Offset
 * changes span at most a day, so the offsets 3 and 25 hours earlier find the one before the change.
 */
export function googleInstant(column: string, zone: string): string {
  const tz = stringLiteral(zone);
  const local = (instant: string) => `timezone(${tz}, ${instant})`;
  const at = (hours: number) =>
    `(${local(`${column} - INTERVAL ${hours} HOUR`)} + INTERVAL ${hours} HOUR)`;
  const exists = (wall: string) => `${local(local(wall))} = ${wall}`;
  const earlier = [3, 25].map((h) => `CASE WHEN ${local(at(h))} = ${column} THEN ${at(h)} END`);
  return `CASE WHEN ${exists(column)} THEN least(${local(column)}, ${earlier.join(", ")}) WHEN ${exists(`${column} - INTERVAL 3 HOUR`)} THEN ${at(3)} ELSE ${at(25)} END`;
}

function checkAmbiguous(name: string, source: DatabaseSource, ambiguous: string[]): void {
  const column = ambiguous[0];
  if (column === undefined || (source.timezone ?? "UTC") === "UTC") return;
  const bigquery = source.type === "bigquery";
  throw new DatabaseError(
    "HM2045",
    `column "${column}" of database source "${name}" is a ${bigquery ? "BigQuery" : "MySQL"} DATETIME or TIMESTAMP, and a query does not say which, so Hatchmark cannot tell a ${source.timezone} wall-clock time from an instant`,
    bigquery
      ? `read it with table:, which knows the column type, or convert it to a UTC DATETIME in the query, such as DATETIME(TIMESTAMP(${column}, '${source.timezone}')) for a DATETIME or DATETIME(${column}) for a TIMESTAMP, and remove timezone from the source`
      : `read it with table:, which knows the column type, or convert it to UTC in the query, such as CONVERT_TZ(${column}, '${source.timezone}', '+00:00') for a DATETIME, and remove timezone from the source`,
  );
}

type Collating = Exclude<DatabaseSource["type"], "postgres" | "posthog" | "snowflake" | "stripe">;

interface Dialect {
  engine: string;
  quote(name: string): string;
  column(name: string, padded: boolean): string;
  text(value: string): string;
  bytes(sql: string): string;
  same(a: string, b: string): string;
  scan: string;
  count: string;
  sensitive: string;
}

const DIALECTS: Record<Collating, Dialect> = {
  bigquery: {
    engine: "BigQuery",
    quote: googleName,
    column: googleName,
    text: googleString,
    bytes: (sql) => `CAST(${sql} AS BYTES)`,
    same: (a, b) => `(CASE WHEN ${a} THEN 1 ELSE 0 END) = (CASE WHEN ${b} THEN 1 ELSE 0 END)`,
    scan: "bigquery_query",
    count: "STRING",
    sensitive: "SELECT COLLATE(region, '') AS region",
  },
  mysql: {
    engine: "MySQL",
    quote: backtick,
    column: backtick,
    text: (text) => `_utf8mb4'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`,
    bytes: (sql) => `CAST(CONVERT(${sql} USING utf8mb4) AS BINARY)`,
    same: (a, b) => `(${a}) <=> (${b})`,
    scan: "mysql_query",
    count: "CHAR",
    sensitive: "SELECT region COLLATE utf8mb4_0900_as_cs AS region",
  },
  sqlserver: {
    engine: "SQL Server",
    quote: (name) => `[${name.replaceAll("]", "]]")}]`,
    column: (name, padded) => {
      const text = `CAST([${name.replaceAll("]", "]]")}] AS nvarchar(max))`;
      return padded ? `RTRIM(${text})` : text;
    },
    text: (text) => `N${stringLiteral(text)}`,
    bytes: (sql) => `CAST(CAST(${sql} AS nvarchar(max)) AS varbinary(max))`,
    same: (a, b) => `(CASE WHEN ${a} THEN 1 ELSE 0 END) = (CASE WHEN ${b} THEN 1 ELSE 0 END)`,
    scan: "mssql_scan",
    count: "nvarchar(40)",
    sensitive: "SELECT region COLLATE Latin1_General_100_CS_AS AS region",
  },
};

const EQUALITIES = { eq: "=", neq: "<>" } as const;

const collationError = (name: string, dialect: Dialect, detail: string) =>
  new DatabaseError(
    "HM2046",
    `database source "${name}" has text that ${dialect.engine}'s collation compares differently from its bytes, in case, accents or trailing spaces, so the numbers would not match ${dialect.engine}: ${detail}`,
    `write filter values exactly as the data stores them, normalize the column in the source's query, such as SELECT LOWER(region) AS region, or make it case- and accent-sensitive, such as ${dialect.sensitive}`,
  );

function predicatesOf(
  name: string,
  dialect: Dialect,
  column: string,
  quoted: string,
  filter: Filter,
): { label: string; collated: string; bytes: string } | undefined {
  const { bytes: bytesOf, text: mysqlString } = dialect;
  const label = `"${column}" ${filter.op}`;
  if (filter.op in EQUALITIES && "value" in filter && typeof filter.value === "string") {
    const op = EQUALITIES[filter.op as keyof typeof EQUALITIES];
    const value = mysqlString(filter.value);
    return {
      label: `${label} ${JSON.stringify(filter.value)}`,
      collated: `${quoted} ${op} ${value}`,
      bytes: `${bytesOf(quoted)} ${op} ${bytesOf(value)}`,
    };
  }
  if ((filter.op === "in" || filter.op === "not_in") && "values" in filter) {
    const values = filter.values.filter((v): v is string => typeof v === "string");
    if (values.length === 0) return undefined;
    const not = filter.op === "not_in" ? "NOT " : "";
    return {
      label: `${label} ${JSON.stringify(values)}`,
      collated: `${quoted} ${not}IN (${values.map(mysqlString).join(", ")})`,
      bytes: `${bytesOf(quoted)} ${not}IN (${values.map((v) => bytesOf(mysqlString(v))).join(", ")})`,
    };
  }
  if (filter.op === "in_table" || filter.op === "not_in_table") {
    throw collationError(
      name,
      dialect,
      `filter ${label} matches text against another table, which ${dialect.engine} compares by the collation and Hatchmark by bytes`,
    );
  }
  const ordered =
    ((filter.op === "gt" || filter.op === "gte" || filter.op === "lt" || filter.op === "lte") &&
      "value" in filter &&
      typeof filter.value === "string") ||
    (filter.op === "between" && (typeof filter.from === "string" || typeof filter.to === "string"));
  if (ordered) {
    throw collationError(
      name,
      dialect,
      `filter ${label} orders text, which ${dialect.engine} orders by the collation and Hatchmark by bytes`,
    );
  }
  return undefined;
}

interface Check {
  key: string;
  label: string;
  mismatch: string;
}

function checksOf(
  name: string,
  dialect: Dialect,
  texts: readonly string[],
  padded: readonly string[],
  use: TextUse,
): Check[] {
  const columnOf = (c: string) => dialect.column(c, padded.includes(c));
  const resolve = (column: string): string | undefined => {
    const found = texts.filter((t) => t.toLowerCase() === column.toLowerCase());
    if (found.length > 1) {
      throw collationError(
        name,
        dialect,
        `column "${column}" matches ${found.map((f) => `"${f}"`).join(" and ")}`,
      );
    }
    return found[0];
  };
  const checks: Check[] = [];
  for (const c of [...new Set(use.grouped.map(resolve))].sort()) {
    if (c === undefined) continue;
    checks.push({
      key: `group:${c}`,
      label: `"${c}" grouped or counted distinct`,
      mismatch: `COUNT(DISTINCT ${dialect.bytes(columnOf(c))}) - COUNT(DISTINCT ${columnOf(c)})`,
    });
  }
  for (const filter of use.filters) {
    const column = resolve(filter.column);
    if (column === undefined) continue;
    const p = predicatesOf(name, dialect, column, columnOf(column), filter);
    if (p === undefined) continue;
    checks.push({
      key: `filter:${p.collated}`,
      label: `filter ${p.label}`,
      mismatch: `SUM(CASE WHEN ${dialect.same(p.collated, p.bytes)} THEN 0 ELSE 1 END)`,
    });
  }
  return [...new Map(checks.map((c) => [c.key, c])).values()];
}

async function runChecks(
  connection: DuckDBConnection,
  name: string,
  source: DatabaseSource,
  dialect: Dialect,
  checks: readonly Check[],
): Promise<void> {
  const { schema, table, statement } = await relationOf(connection, name, source);
  const from =
    statement !== undefined
      ? statement
      : `SELECT * FROM ${[schema, table]
          .filter((p) => p !== undefined)
          .map(dialect.quote)
          .join(".")}`;
  const select = `SELECT ${checks.map((c) => `CAST(${c.mismatch} AS ${dialect.count})`).join(", ")}`;
  const inner =
    statement !== undefined && source.type === "sqlserver"
      ? sqlserverQuery(statement, select)
      : `${select} FROM (\n${from}\n) AS hm_q`;
  const row =
    (
      await connection.runAndReadAll(
        `SELECT * FROM ${dialect.scan}('hm_db', ${stringLiteral(inner)})`,
      )
    ).getRows()[0] ?? [];
  const failed = checks.flatMap((c, i) => {
    const mismatched = Number(row[i] ?? 0);
    return mismatched === 0 ? [] : [`${c.label} (${mismatched} rows or groups differ)`];
  });
  if (failed.length > 0) throw collationError(name, dialect, failed.join(", "));
}

async function readHeader(file: string): Promise<Header | undefined> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    const text = (
      await connection.runAndReadAll(
        "SELECT decode(value) FROM parquet_kv_metadata($file) WHERE decode(key) = 'hatchmark'",
        { file: literalGlob(file) },
      )
    ).getRows()[0]?.[0];
    if (typeof text !== "string") return undefined;
    const header = JSON.parse(Buffer.from(text, "base64").toString("utf8")) as Header;
    return header.format === FORMAT ? header : undefined;
  } catch {
    return undefined;
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

interface RemoteSchema {
  columns: { name: string; type: string }[];
  decimals: string[];
  chars: string[];
}

/**
 * The columns describe last read from each database source, by source name, shared by the stores
 * of one long-running process so a database is described once. An entry holds one definition and
 * connection of its source; describing another replaces it. A store forgets the entry when a copy
 * finds the source's columns changed, and counts that in changed.
 */
export interface SchemaMemo {
  readonly entries: Map<string, { key: string; reading: Promise<RemoteSchema> }>;
  changed: number;
}

export function createSchemaMemo(): SchemaMemo {
  return { entries: new Map(), changed: 0 };
}

/**
 * A store of database copies for one project directory. env holds the connection strings and
 * HATCHMARK_STATE_DIR, where the copies are kept when it is set.
 */
export function createDatabaseStore(options: {
  root: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Fetch into .hatchmark/tmp and remove the copies on close, leaving the cache as it was. */
  readOnly?: boolean;
  now?: () => Date;
  /** Reuses what earlier stores described; failed descriptions are not kept. */
  schemas?: SchemaMemo;
}): DatabaseStore & { state: string; root: string } {
  const { root } = options;
  const state = stateDir(root, options.env);
  const env = operatorEnvironment(options.env);
  const now = options.now ?? (() => new Date());
  const fetched = new Map<string, Promise<DatabaseCopy>>();
  const remote = createRemoteStore({ ...options, state });
  const sessions = new Set<DatabaseSession>();
  const openSession = (name: string, source: DatabaseSource) =>
    new Promise<DatabaseSession>((resolve, reject) => {
      let finish = () => {};
      const done = new Promise<void>((r) => {
        finish = r;
      });
      const closed = withDatabase(env, name, source, async (connection) => {
        const found = await relationOf(connection, name, source);
        const relation =
          found.statement !== undefined
            ? `(${found.statement}) AS "hm_q"`
            : [found.schema, found.table]
                .filter((p): p is string => p !== undefined)
                .map(quote)
                .join(".");
        await connection.run("BEGIN TRANSACTION");
        const secret = env[source.env];
        const session: DatabaseSession = {
          relation,
          async query(sql) {
            try {
              const reader = await connection.runAndReadAll(sql);
              return { types: reader.columnTypes().map(String), rows: reader.getRows() };
            } catch (error) {
              throw new DatabaseError(
                "HM2015",
                redact(
                  `a query pushed to database source "${name}" failed: ${message(error)}`,
                  secret,
                  source.type,
                ),
                "set read: window on the source to run this metric on a local copy",
              );
            }
          },
          async close() {
            sessions.delete(session);
            finish();
            await closed.catch(() => undefined);
          },
        };
        sessions.add(session);
        resolve(session);
        await done;
        await connection.run("COMMIT").catch(() => undefined);
      });
      closed.catch(reject);
    });
  const temporaryScratch = `.hatchmark/tmp/hatchmark-db-${randomUUID()}`;
  const temporary = `${temporaryScratch}/copies`;
  let ownedTemporary: Promise<Scratch> | undefined;
  const ownTemporary = () => {
    ownedTemporary ??= ownScratch(absolute(temporaryScratch), [absolute(temporary)]);
    return ownedTemporary;
  };
  const absolute = (relative: string) => copyPath(root, state, relative);
  const dir = absolute(DATABASE_DIR);

  const copiesOf = async (name: string) =>
    (await readdir(dir).catch(() => [] as string[])).filter(
      (n) => n.startsWith(`${name}.`) && n.endsWith(".parquet"),
    );

  const headers = new Map<string, Header>();
  const toCopy = (file: string, header: Header, origin: DatabaseCopy["origin"]): DatabaseCopy => {
    headers.set(file, header);
    return {
      file,
      stored_at: header.stored_at,
      columns: header.columns,
      decimals: header.decimals,
      origin,
      ...(header.copied !== undefined ? { copied: header.copied } : {}),
    };
  };

  let secret: Promise<string> | undefined;
  const keyFile = path.join(state, "copy-key");
  const shownKey = shownPath(root, keyFile);
  const readKey = async (): Promise<string | undefined> => {
    const text = await readFile(keyFile, "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    if (/^[0-9a-f]{64}$/.test(text)) return text;
    throw new DatabaseError(
      "HM2015",
      `the key that names database copies, ${shownKey}, is damaged`,
      `delete ${shownKey} and ${shownPath(root, path.join(state, "cache"))}; the next command creates them again`,
    );
  };
  const keySecret = (): Promise<string> =>
    (secret ??= (async () => {
      const known = await readKey();
      if (known !== undefined) return known;
      const fresh = randomBytes(32).toString("hex");
      if (options.readOnly) return fresh;
      await mkdir(path.dirname(keyFile), { recursive: true });
      const staged = `${keyFile}.${randomUUID()}.tmp`;
      await writeFile(staged, fresh, { mode: 0o600 });
      try {
        await link(staged, keyFile);
        return fresh;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const winner = await readKey();
        if (winner === undefined) throw error;
        return winner;
      } finally {
        await rm(staged, { force: true });
      }
    })());
  const hmac = async (value: unknown) =>
    createHmac("sha256", await keySecret())
      .update(canonicalJson(value))
      .digest("hex");
  const baseOf = (source: DatabaseSource) =>
    hmac({ format: FORMAT, source, connection: env[source.env] ?? null });
  const memoKey = (source: DatabaseSource) =>
    sha256(canonicalJson({ format: FORMAT, source, connection: env[source.env] ?? null }));
  const keyOf = async (source: DatabaseSource, columns: Projection | undefined) => {
    const base = await baseOf(source);
    const kept =
      ("read" in source && source.read === "copy") || columns === undefined || columns === null
        ? null
        : [...new Set(columns.map((c) => c.toLowerCase()))].sort();
    return { base, key: kept === null ? base : await hmac({ base, columns: kept }), kept };
  };

  let projection: Readonly<Record<string, Projection>> = {};
  const described = new Map<string, string>();
  const pinned = new Set<string>();
  const chars = new Map<string, string[]>();

  const fetch = (
    name: string,
    source: DatabaseSource,
    { base, key, kept }: { base: string; key: string; kept: string[] | null },
  ): Promise<DatabaseCopy> => {
    const relative = options.readOnly
      ? `${temporary}/${name}.parquet`
      : `${DATABASE_DIR}/${name}.${key.slice(0, 32)}.parquet`;
    const final = absolute(relative);
    let fresh = "";
    return withDatabase(
      env,
      name,
      source,
      async (connection) => {
        const remote = await describeRemote(connection, name, source);
        const copied = projected(kept, remote.columns);
        const seen = described.get(name);
        if (seen !== undefined && seen !== JSON.stringify(remote.columns)) {
          const memo = options.schemas;
          if (memo?.entries.get(name)?.key === memoKey(source)) {
            memo.entries.delete(name);
            memo.changed++;
          }
          throw new DatabaseError(
            "HM2015",
            `the columns of database source "${name}" changed while the command ran`,
            "run the command again",
          );
        }
        const header: Header = {
          format: FORMAT,
          key,
          source: name,
          select: selectOf(source),
          stored_at: now().toISOString(),
          columns: remote.columns,
          decimals: remote.decimals,
          texts: remote.texts,
          ambiguous: remote.ambiguous,
          chars: remote.chars,
          padded: remote.padded,
          base,
          ...(copied !== undefined ? { copied } : {}),
        };
        if (options.readOnly) await ownTemporary();
        else await mkdir(path.dirname(final), { recursive: true });
        const encoded = Buffer.from(JSON.stringify(header), "utf8").toString("base64");
        try {
          await connection.run(
            `COPY (${remote.select(copied)}) TO ${stringLiteral(fresh)} (FORMAT parquet, KV_METADATA {hatchmark: '${encoded}'})`,
          );
          await rm(`${final}${CHECKS}`, { force: true });
          await rename(fresh, final);
        } catch (error) {
          await rm(fresh, { force: true });
          throw error;
        }
        if (!options.readOnly) {
          for (const other of await copiesOf(name)) {
            const file = path.join(dir, other);
            if (file === final) continue;
            await rm(file, { force: true });
            await rm(`${file}${CHECKS}`, { force: true });
          }
        }
        return toCopy(relative, header, "database");
      },
      true,
      () => {
        fresh = `${final}.${randomUUID()}.tmp`;
        return fresh;
      },
      kept,
      state,
    );
  };

  const usable = (name: string, source: DatabaseSource, copy: DatabaseCopy): DatabaseCopy => {
    checkAmbiguous(name, source, headers.get(copy.file)?.ambiguous ?? []);
    return copy;
  };

  const reusable = async (
    name: string,
    source: DatabaseSource,
    key: string,
  ): Promise<DatabaseCopy | undefined> => {
    const limit = maxAgeMs(source);
    if (limit === undefined) return undefined;
    const relative = `${DATABASE_DIR}/${name}.${key.slice(0, 32)}.parquet`;
    const info = await stat(absolute(relative)).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const header = await readHeader(absolute(relative));
    if (header?.key !== key) return undefined;
    const seen = described.get(name);
    if (seen !== undefined && seen !== JSON.stringify(header.columns)) return undefined;
    const age = now().getTime() - Date.parse(header.stored_at);
    return age >= 0 && age < limit
      ? usable(name, source, toCopy(relative, header, "cached"))
      : undefined;
  };

  const passed = new Map<string, Set<string>>();
  const passedChecks = async (file: string): Promise<Set<string>> => {
    const known = passed.get(file);
    if (known !== undefined) return known;
    const text = await readFile(`${absolute(file)}${CHECKS}`, "utf8").catch(() => "[]");
    const loaded = new Set<string>(JSON.parse(text) as string[]);
    passed.set(file, loaded);
    return loaded;
  };

  const store: DatabaseStore & { state: string; root: string } = {
    project(columns) {
      projection = columns;
    },
    async copy(name, source) {
      if (isRemoteSource(source)) return remote.copy(name, source);
      const keys = await keyOf(source, projection[name]);
      const memo = `${name}\n${keys.key}`;
      const limit = maxAgeMs(source);
      const existing = fetched.get(memo);
      const loading = (async () => {
        const previous = await existing?.catch(() => undefined);
        if (
          previous !== undefined &&
          !(source.type === "postgres" && source.read === "aggregate")
        ) {
          const age = now().getTime() - Date.parse(previous.stored_at);
          if (pinned.has(name) || limit === undefined || age < limit) return previous;
        }
        return (await reusable(name, source, keys.key)) ?? fetch(name, source, keys);
      })();
      fetched.set(memo, loading);
      return loading;
    },
    async describe(name, source) {
      const base = await baseOf(source);
      const limit = maxAgeMs(source);
      let young: DatabaseCopy | undefined;
      for (const file of limit === undefined ? [] : await copiesOf(name)) {
        const header = await readHeader(path.join(dir, file));
        if (header?.base !== base) continue;
        const age = now().getTime() - Date.parse(header.stored_at);
        if (age < 0 || age >= (limit ?? 0)) continue;
        if (young !== undefined && header.stored_at <= young.stored_at) continue;
        young = toCopy(`${DATABASE_DIR}/${file}`, header, "cached");
      }
      if (young !== undefined) {
        fetched.set(`${name}\n${headers.get(young.file)?.key}`, Promise.resolve(young));
        described.set(name, JSON.stringify(young.columns));
        pinned.add(name);
        chars.set(name, headers.get(young.file)?.chars ?? []);
        return usable(name, source, young);
      }
      pinned.delete(name);
      const secret = env[source.env];
      if (secret === undefined || secret === "") {
        const select = canonicalJson(selectOf(source));
        let newest: DatabaseCopy | undefined;
        for (const file of await copiesOf(name)) {
          const header = await readHeader(path.join(dir, file));
          if (header === undefined || canonicalJson(header.select) !== select) continue;
          if (newest === undefined || header.stored_at > newest.stored_at) {
            newest = toCopy(`${DATABASE_DIR}/${file}`, header, "copy");
          }
        }
        if (newest !== undefined) {
          chars.set(name, headers.get(newest.file)?.chars ?? []);
          return usable(name, source, newest);
        }
      }
      const read = () =>
        withDatabase(
          env,
          name,
          source,
          async (connection): Promise<RemoteSchema> => {
            const remote = await describeRemote(connection, name, source);
            return { columns: remote.columns, decimals: remote.decimals, chars: remote.chars };
          },
          false,
          undefined,
          undefined,
          state,
        );
      const memo = options.schemas;
      const key = memoKey(source);
      const kept = memo?.entries.get(name);
      let reading = kept?.key === key ? kept.reading : undefined;
      if (reading === undefined) {
        const started = read();
        reading = started;
        if (memo !== undefined) {
          memo.entries.set(name, { key, reading: started });
          started.catch(() => {
            if (memo.entries.get(name)?.reading === started) memo.entries.delete(name);
          });
        }
      }
      const schema = await reading;
      described.set(name, JSON.stringify(schema.columns));
      chars.set(name, schema.chars);
      return { columns: schema.columns, decimals: schema.decimals, origin: "database" as const };
    },
    checkChars(name, source, use) {
      checkChars(name, source, chars.get(name) ?? [], use);
    },
    async chars(name, source) {
      const copy = await store.copy(name, source);
      return headers.get(copy.file)?.chars ?? [];
    },
    async verify(name, source, use) {
      const copy = await store.copy(name, source);
      checkChars(name, source, headers.get(copy.file)?.chars ?? [], use);
      if (
        source.type === "postgres" ||
        source.type === "posthog" ||
        source.type === "snowflake" ||
        source.type === "stripe"
      ) {
        return;
      }
      const dialect = DIALECTS[source.type];
      const done = await passedChecks(copy.file);
      const header = headers.get(copy.file);
      const checks = checksOf(name, dialect, header?.texts ?? [], header?.padded ?? [], use).filter(
        (c) => !done.has(c.key),
      );
      if (checks.length === 0) return;
      await withDatabase(env, name, source, (connection) =>
        runChecks(connection, name, source, dialect, checks),
      );
      for (const c of checks) done.add(c.key);
      await writeFile(`${absolute(copy.file)}${CHECKS}`, JSON.stringify([...done].sort()));
    },
    session(name, source) {
      return openSession(name, source);
    },
    state,
    root,
    async close() {
      for (const session of [...sessions]) await session.close();
      await remote.close();
      await (await ownedTemporary?.catch(() => undefined))?.remove();
    },
  };
  return store;
}
