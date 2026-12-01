import type { DuckDBConnection } from "@duckdb/node-api";
import { quote } from "../compiler/index.js";
import type { DatabaseSource } from "../spec/index.js";
import { authority, type Reply, sendThrough } from "./credentials.js";
import { DatabaseError } from "./database.js";
import { startEgressGuard } from "./egress.js";
import { caBundle, networkSettings, proxyProblem } from "./network.js";

export type PosthogSource = Extract<DatabaseSource, { type: "posthog" }>;

export const POSTHOG_HOST = "https://us.posthog.com";

/**
 * The most rows a query result may hold. PostHog returns at most 50,000 rows to an API query and
 * proves a result complete with one probe row past the limit, so it allows 49,999.
 */
export const POSTHOG_ROW_LIMIT = 49_999;

const REQUEST_TIMEOUT_MS = 120_000;

/** The table that holds a PostHog source's result while one command reads it. */
export const POSTHOG_TABLE = "hm_posthog";

const RAW_TABLE = "hm_posthog_raw";

type ColumnType = { type: string; text: boolean } | { unreadable: string };

const NARROW_INTEGERS: Record<string, string> = {
  Int8: "TINYINT",
  Int16: "SMALLINT",
  Int32: "INTEGER",
  UInt8: "UTINYINT",
  UInt16: "USMALLINT",
  UInt32: "UINTEGER",
};

const WIDE_INTEGERS: Record<string, string> = {
  Int64: "BIGINT",
  UInt64: "UBIGINT",
};

const DECIMAL_PRECISION: Record<string, number> = { "32": 9, "64": 18, "128": 38, "256": 76 };

/**
 * The DuckDB type a column of a ClickHouse type is read as. text is true when PostHog must send the
 * value as ClickHouse text: its JSON answer writes decimals as floats, NaN and infinity as null, and
 * 64-bit integers past the range a JSON number holds exactly in JavaScript.
 */
export function columnType(clickhouse: string): ColumnType {
  let type = clickhouse.trim();
  for (;;) {
    const wrapped = /^(?:Nullable|LowCardinality)\((.*)\)$/s.exec(type);
    if (wrapped === null) break;
    type = (wrapped[1] ?? "").trim();
  }
  if (/^(String|FixedString\(\d+\)|UUID|IPv4|IPv6|Enum(8|16)?\(.*\)|Nothing)$/s.test(type)) {
    return { type: "VARCHAR", text: false };
  }
  if (type === "Bool") return { type: "BOOLEAN", text: false };
  const narrow = NARROW_INTEGERS[type];
  if (narrow !== undefined) return { type: narrow, text: false };
  const wide = WIDE_INTEGERS[type];
  if (wide !== undefined) return { type: wide, text: true };
  if (/^U?Int(128|256)$/.test(type)) {
    return { unreadable: `a ClickHouse ${type}, with more digits than a copied column keeps` };
  }
  if (type === "Float32") return { type: "FLOAT", text: true };
  if (type === "Float64") return { type: "DOUBLE", text: true };
  const decimal =
    /^Decimal\((\d+),\s*(\d+)\)$/.exec(type) ?? /^Decimal(32|64|128|256)\((\d+)\)$/.exec(type);
  if (decimal !== null) {
    const precision = type.startsWith("Decimal(")
      ? Number(decimal[1])
      : (DECIMAL_PRECISION[decimal[1] ?? ""] ?? 0);
    if (precision > 38) {
      return { unreadable: `a ClickHouse ${type}, with more than the 38 digits DuckDB keeps` };
    }
    return { type: `DECIMAL(${precision},${Number(decimal[2])})`, text: true };
  }
  if (type === "Date" || type === "Date32") return { type: "DATE", text: false };
  if (/^DateTime(64)?(\(.*\))?$/s.test(type)) {
    return { type: "TIMESTAMP WITH TIME ZONE", text: false };
  }
  return { type: "VARCHAR", text: true };
}

/** The text an integer or decimal column of a DuckDB type must match to be cast without rounding. */
function exactText(type: string): string | undefined {
  if (type === "BIGINT" || type === "UBIGINT") return "-?[0-9]+";
  const decimal = /^DECIMAL\((\d+),(\d+)\)$/.exec(type);
  if (decimal === null) return undefined;
  const scale = Number(decimal[2]);
  const whole = `-?[0-9]{1,${Math.max(1, Number(decimal[1]) - scale)}}`;
  return scale === 0 ? whole : `${whole}(\\.[0-9]{1,${scale}})?`;
}

const hogqlName = (name: string) => `\`${name.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;

interface Answer {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  hasMore?: boolean;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function detailOf(reply: string, key: string): string {
  const body = reply.replaceAll(key, "***");
  try {
    const json = JSON.parse(body) as Record<string, unknown>;
    for (const key of ["detail", "error", "message"]) {
      const value = json[key];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
  } catch {}
  return body.trim().slice(0, 300) || "no details";
}

/** Seconds a Retry-After header asks to wait: a number of seconds, or an HTTP date. */
export function retryAfterSeconds(
  header: string | undefined,
  now = Date.now(),
): number | undefined {
  const value = header?.trim() ?? "";
  if (value === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value));
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

/** The PostHog instance a source reads from, without a trailing slash. */
export const posthogOrigin = (source: PosthogSource) =>
  new URL(source.host ?? POSTHOG_HOST).href.replace(/\/+$/, "");

async function send(
  name: string,
  source: PosthogSource,
  key: string,
  env: Readonly<Record<string, string | undefined>>,
  sql: string,
  limit?: number,
): Promise<Answer> {
  const origin = posthogOrigin(source);
  const url = new URL(`${origin}/api/projects/${source.project}/query/`);
  const network = networkSettings(env);
  const tls = url.protocol === "https:";
  const proxy = network.proxies[tls ? "https" : "http"];
  if (
    proxy !== undefined &&
    "problem" in proxy &&
    !proxy.bypass(url.hostname, Number(url.port || (tls ? 443 : 80)))
  ) {
    throw proxyProblem(proxy);
  }
  const ca = tls ? await caBundle(network) : undefined;
  const body = JSON.stringify({
    query: {
      kind: "HogQLQuery",
      query: sql,
      modifiers: { convertToProjectTimezone: false },
      ...(limit !== undefined ? { limit } : {}),
    },
    refresh: "force_blocking",
    name: `hatchmark source ${name}`,
  });
  const guard = await startEgressGuard([authority(url)], network.proxies, { blockLinkLocal: true });
  let reply: Reply;
  try {
    reply = await sendThrough(
      guard,
      ca,
    )({
      url,
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    const refused = guard.refused[0];
    throw new DatabaseError(
      "HM2041",
      refused === undefined
        ? `cannot reach PostHog at ${origin} for source "${name}": ${message(error)}`
        : `Hatchmark does not send source "${name}"'s API key to ${refused}`,
      "check host, and that this machine can reach it",
    );
  } finally {
    await guard.close();
  }
  const { status } = reply;
  const detail = detailOf(reply.body, key);
  if (status === 401) {
    throw new DatabaseError(
      "HM2041",
      `PostHog at ${origin} refused the API key in ${source.env} for source "${name}": ${detail}`,
      "use a personal API key with the Query Read scope, created in PostHog under Settings, Personal API keys",
    );
  }
  if (status === 403) {
    throw new DatabaseError(
      "HM2041",
      `PostHog at ${origin} does not let the API key in ${source.env} query project ${source.project} for source "${name}": ${detail}`,
      "give the key the Query Read scope and access to the project, or check project",
    );
  }
  if (status === 404) {
    throw new DatabaseError(
      "HM2041",
      `PostHog at ${origin} has no project ${source.project} for source "${name}"`,
      "check project against the id in the project's settings, and host: US Cloud is https://us.posthog.com and EU Cloud https://eu.posthog.com",
    );
  }
  if (status === 429) {
    const seconds = retryAfterSeconds([reply.headers["retry-after"]].flat()[0]);
    throw new DatabaseError(
      "HM2059",
      `PostHog at ${origin} is limiting queries for source "${name}": ${detail}${seconds !== undefined ? `; it asks to retry after ${seconds} s` : ""}`,
      "run the command again after that. Set max_age so builds reuse the copy, and query fewer days: PostHog limits API queries per hour and by the bytes they read",
    );
  }
  if (status === 400) {
    throw new DatabaseError(
      "HM2051",
      `the query of database source "${name}" fails in PostHog: ${detail}`,
      "run the query in PostHog's SQL editor to fix it. Hatchmark reads it as SELECT * FROM (<query>), so it must be one SELECT",
    );
  }
  if (status !== 200) {
    throw new DatabaseError(
      "HM2041",
      `PostHog at ${origin} answered ${status} for source "${name}": ${detail}`,
      "run the command again; if it keeps failing, check that host is a PostHog instance and that it is up",
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(reply.body);
  } catch {}
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new DatabaseError(
      "HM2041",
      `PostHog at ${origin} did not answer source "${name}" with JSON`,
      "check that host is a PostHog instance, not a page in front of it",
    );
  }
  const { results, types, columns: names, hasMore } = json as Record<string, unknown>;
  if (!Array.isArray(results) || !Array.isArray(types)) {
    throw new DatabaseError(
      "HM2041",
      `PostHog at ${origin} answered source "${name}" without rows and column types`,
      "check that host is a PostHog instance that runs HogQL queries",
    );
  }
  const named: unknown[] = Array.isArray(names) ? names : [];
  const columns = types.map((entry: unknown, i) => {
    const pair: unknown[] = Array.isArray(entry) ? entry : [named[i], entry];
    return { name: String(named[i] ?? pair[0] ?? ""), type: String(pair[1] ?? "") };
  });
  return {
    columns,
    rows: results as unknown[][],
    ...(typeof hasMore === "boolean" ? { hasMore } : {}),
  };
}

const textOf = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
};

/**
 * Runs a PostHog source's query and loads its result into POSTHOG_TABLE on the connection; without
 * rows, the table gets only the result's columns. Throws DatabaseError with unredacted messages.
 */
export async function loadPosthog(
  connection: DuckDBConnection,
  options: {
    name: string;
    source: PosthogSource;
    key: string;
    env: Readonly<Record<string, string | undefined>>;
    statement: string;
    rows: boolean;
  },
): Promise<void> {
  const { name, source, key, env, statement } = options;
  if (/[^\x21-\x7e]/.test(key)) {
    throw new DatabaseError(
      "HM2041",
      `the API key in ${source.env} for database source "${name}" holds spaces, line breaks or other characters an API key never has`,
      `set ${source.env} to the key alone, as PostHog shows it`,
    );
  }
  const probe = await send(name, source, key, env, `SELECT * FROM (\n${statement}\n) LIMIT 0`);
  const seen = new Map<string, string>();
  const columns = probe.columns.map(({ name: column, type }) => {
    const other = seen.get(column.toLowerCase());
    if (column === "" || other !== undefined) {
      throw new DatabaseError(
        "HM2051",
        column === ""
          ? `the query of database source "${name}" returns a column without a name`
          : `the query of database source "${name}" returns two columns named "${other}" and "${column}"`,
        "give every column its own name with AS, such as count() AS signups",
      );
    }
    seen.set(column.toLowerCase(), column);
    const read = columnType(type);
    if ("unreadable" in read) {
      throw new DatabaseError(
        "HM2043",
        `column "${column}" of database source "${name}" is ${read.unreadable}`,
        `cast it in the query, such as toDecimal(${column}, 2) AS ${column}, or toFloat(${column}) AS ${column}`,
      );
    }
    return { name: column, ...read };
  });
  if (columns.length === 0) {
    throw new DatabaseError(
      "HM2051",
      `the query of database source "${name}" returns no columns`,
      "select at least one column",
    );
  }
  await connection.run(
    `CREATE TABLE ${RAW_TABLE} (${columns.map((c) => `${quote(c.name)} VARCHAR`).join(", ")})`,
  );
  if (options.rows) {
    const list = columns.some((c) => c.text)
      ? columns
          .map((c) =>
            c.text
              ? `accurateCast(${hogqlName(c.name)}, 'Nullable(String)') AS ${hogqlName(c.name)}`
              : hogqlName(c.name),
          )
          .join(", ")
      : "*";
    const answer = await send(
      name,
      source,
      key,
      env,
      `SELECT ${list} FROM (\n${statement}\n)`,
      POSTHOG_ROW_LIMIT,
    );
    if (answer.hasMore === undefined) {
      throw new DatabaseError(
        "HM2041",
        `PostHog did not say whether the result of source "${name}" is complete`,
        "update the PostHog instance: Hatchmark needs one that reports hasMore for HogQL queries",
      );
    }
    if (answer.hasMore || answer.rows.length > POSTHOG_ROW_LIMIT) {
      throw new DatabaseError(
        "HM2051",
        `the query of database source "${name}" returns more than 49,999 rows, the most PostHog returns to one query`,
        "aggregate in the query, such as one row per day and plan with count() and GROUP BY, or read fewer days",
      );
    }
    const changed =
      answer.columns.length !== columns.length ||
      answer.columns.some((read, i) => {
        const expected = columns[i];
        const wire = columnType(read.type);
        return (
          expected === undefined ||
          read.name !== expected.name ||
          "unreadable" in wire ||
          (expected.text ? wire.type !== "VARCHAR" || wire.text : wire.type !== expected.type)
        );
      });
    if (changed) {
      throw new DatabaseError(
        "HM2015",
        `the columns or column types of database source "${name}" changed while the command ran`,
        "run the command again",
      );
    }
    const appender = await connection.createAppender(RAW_TABLE);
    try {
      for (const row of answer.rows) {
        if (!Array.isArray(row) || row.length !== columns.length) {
          throw new DatabaseError(
            "HM2041",
            `PostHog answered source "${name}" with a row that does not match its columns`,
            "run the command again",
          );
        }
        for (const value of row) {
          const text = textOf(value);
          if (text === null) appender.appendNull();
          else appender.appendVarchar(text);
        }
        appender.endRow();
      }
      appender.flushSync();
    } finally {
      appender.closeSync();
    }
  }
  for (const column of columns) {
    const shape = exactText(column.type);
    if (shape === undefined) continue;
    const reader = await connection.runAndReadAll(
      `SELECT count(*) FROM ${RAW_TABLE} WHERE NOT regexp_full_match(${quote(column.name)}, '${shape}')`,
    );
    if (Number(reader.getRows()[0]?.[0] ?? 0) > 0) {
      throw new DatabaseError(
        "HM2015",
        `column "${column.name}" of database source "${name}" changed type while the command ran: it holds values that are not ${column.type}`,
        "run the command again",
      );
    }
  }
  await connection.run(
    `CREATE TABLE ${POSTHOG_TABLE} AS SELECT ${columns
      .map((c) => `CAST(${quote(c.name)} AS ${c.type}) AS ${quote(c.name)}`)
      .join(", ")} FROM ${RAW_TABLE}`,
  );
  await connection.run(`DROP TABLE ${RAW_TABLE}`);
}
