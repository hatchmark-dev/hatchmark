import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBBlobValue, type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { canonicalJson, ORDINAL, quote } from "../compiler/index.js";
import type { RemoteSource } from "../spec/index.js";
import { type AmbientCredentials, assertAmbientAllowed, sourceCredentials } from "./credentials.js";
import { DATABASE_DIR, type DatabaseCopy, DatabaseError } from "./database.js";
import { loadSource } from "./duckdb.js";
import { type EgressGuard, startEgressGuard } from "./egress.js";
import {
  HELD_PROXY_EXCLUSION,
  holdProxyExclusions,
  installExtension,
  isLinkLocal,
  type NetworkSettings,
  networkSettings,
  operatorEnvironment,
} from "./network.js";
import { ownScratch, type Scratch } from "./scratch.js";
import { copyPath, literalGlob, stateDir } from "./state.js";

const FORMAT = 2;

interface Listing {
  key: string;
  size: string;
  modified: string;
}

interface Meta {
  format: number;
  key: string;
  stored_at: string;
  listing: Listing[];
  /** When this machine first saw this listing. */
  observed_at: string;
  /** Every object was last modified well before its download, so a rewrite would change the listing. */
  settled: boolean;
}

// Stores list modification times to the second, so a rewrite of the same size within that second
// lists the same: an object modified this close to its download is downloaded again next time, like
// git's racily clean index entries. Modification times come from the store's clock, so they are
// compared with the store's own Date header, never with this machine's clock.
const RACY_MS = 5_000;

// DuckDB's azure extension sends its requests outside DuckDB's HTTP log, and the log keeps the
// response headers only inside the text of each entry.
async function storeTime(connection: DuckDBConnection): Promise<number | undefined> {
  const rows = (
    await connection.runAndReadAll("SELECT message FROM duckdb_logs WHERE type = 'HTTP'")
  ).getRows();
  let latest: number | undefined;
  for (const [message] of rows) {
    const response = String(message).split("'response':")[1] ?? "";
    const date = /[{,\s]date='([^']*)'/i.exec(response)?.[1];
    const time = date === undefined ? Number.NaN : Date.parse(date);
    if (!Number.isNaN(time)) latest = Math.max(latest ?? time, time);
  }
  return latest;
}

const isolated = {
  allow_persistent_secrets: "false",
  autoload_known_extensions: "false",
  autoinstall_known_extensions: "false",
};

/** Downloads cloud storage sources into the cache and reads them into Parquet copies. */
export interface RemoteStore {
  copy(name: string, source: RemoteSource): Promise<DatabaseCopy>;
  close(): Promise<void>;
}

const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;

const utf8Order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

const maxAgeMs = (source: RemoteSource): number | undefined => {
  const age = source.max_age;
  if (age === undefined) return undefined;
  if ("minutes" in age) return age.minutes * 60_000;
  if ("hours" in age) return age.hours * 3_600_000;
  return age.days * 86_400_000;
};

const sameListing = (a: Listing[], b: Listing[]) => canonicalJson(a) === canonicalJson(b);

function variable(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  variableName: string | undefined,
  field: string,
): string {
  const value = variableName === undefined ? undefined : env[variableName];
  if (value !== undefined && value !== "") return value;
  throw new DatabaseError(
    "HM2047",
    `environment variable ${variableName ?? field} for cloud storage source "${name}" is not set or empty`,
    `set ${variableName ?? field} to the credential, for example in .env, which hatchmark reads and git should ignore`,
  );
}

// DuckDB's httpfs signs a request with AWS_* variables from the environment whenever no secret
// matches its URL, and fills a secret's unset session token from AWS_SESSION_TOKEN; every field is
// therefore set and the secret is scoped to the bucket of the one path the instance reads.
function secretOf(
  name: string,
  source: RemoteSource,
  env: Readonly<Record<string, string | undefined>>,
  proxy: string,
  ambient: AmbientCredentials | undefined,
): { statement: string; extension: string; secrets: string[]; egress: string[] } {
  const match = /^([a-z0-9]+):\/\/([^/]+)\//.exec(source.path);
  const scheme = match?.[1] ?? "";
  const scope = sqlText(`${scheme}://${match?.[2] ?? ""}`);
  const storage = source.storage;
  if (ambient?.cloud === "azure") {
    const account = storage.account ?? "";
    return {
      statement: `CREATE SECRET hm_source (TYPE azure, PROVIDER access_token, ACCESS_TOKEN ${sqlText(ambient.token)}, ACCOUNT_NAME ${sqlText(account)}, HTTP_PROXY ${sqlText(`http://${proxy}`)}, SCOPE ${scope})`,
      extension: "azure",
      secrets: ambient.secrets,
      egress: [`${account}.blob.core.windows.net:443`],
    };
  }
  if (scheme === "azure" || scheme === "az") {
    const connection = variable(
      name,
      env,
      storage.connection_string_env,
      "storage.connection_string_env",
    );
    return {
      statement: `CREATE SECRET hm_source (TYPE azure, PROVIDER config, CONNECTION_STRING ${sqlText(connection)}, HTTP_PROXY ${sqlText(`http://${proxy}`)}, SCOPE ${scope})`,
      extension: "azure",
      secrets: [connection],
      egress: azureEgress(name, storage.connection_string_env, connection),
    };
  }
  const keyId =
    ambient?.cloud === "aws"
      ? ambient.keyId
      : variable(name, env, storage.key_id_env, "storage.key_id_env");
  const secret =
    ambient?.cloud === "aws"
      ? ambient.secret
      : variable(name, env, storage.secret_env, "storage.secret_env");
  const token = ambient?.cloud === "aws" ? ambient.token : "";
  const gcs = scheme === "gcs" || scheme === "gs";
  const region = storage.region ?? (gcs ? "auto" : "us-east-1");
  const endpoint = storeEndpoint(storage.endpoint, gcs, region);
  const style = storage.url_style ?? (gcs ? "path" : "vhost");
  const fields = [
    `TYPE ${gcs ? "gcs" : "s3"}`,
    "PROVIDER config",
    `KEY_ID ${sqlText(keyId)}`,
    `SECRET ${sqlText(secret)}`,
    `SESSION_TOKEN ${sqlText(token)}`,
    `REGION ${sqlText(region)}`,
    `ENDPOINT ${sqlText(endpoint)}`,
    `URL_STYLE ${sqlText(style)}`,
    `USE_SSL ${storage.use_ssl === false ? "false" : "true"}`,
    `SCOPE ${scope}`,
  ];
  const port = /:\d+$/.test(endpoint) ? "" : storage.use_ssl === false ? ":80" : ":443";
  const bucket = match?.[2] ?? "";
  return {
    statement: `CREATE SECRET hm_source (${fields.join(", ")})`,
    extension: "httpfs",
    secrets: ambient?.secrets ?? [keyId, secret],
    egress: [
      style === "vhost" && !(bucket.includes(".") && storage.use_ssl !== false)
        ? `${bucket}.${endpoint}${port}`
        : `${endpoint}${port}/${bucket}`,
    ],
  };
}

const GLOBAL_S3 = /^s3\.amazonaws\.com(:443)?$/i;

// DuckDB's httpfs sends requests for the global endpoint s3.amazonaws.com to s3.<region>.amazonaws.com,
// which is not where China's regions are served, and reads a bucket whose name has a dot with
// path-style URLs over HTTPS whatever URL_STYLE says; the endpoint and the egress follow the host
// DuckDB reaches.
function storeEndpoint(configured: string | undefined, gcs: boolean, region: string): string {
  const host = configured?.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (gcs) return host ?? "storage.googleapis.com";
  if (host !== undefined && !GLOBAL_S3.test(host)) return host;
  return `s3.${region}.${region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}`;
}

function azureEgress(name: string, variableName: string | undefined, connection: string): string[] {
  const fields = new Map(
    connection
      .split(";")
      .map((part) => [
        part.slice(0, part.indexOf("=")).trim().toLowerCase(),
        part.slice(part.indexOf("=") + 1).trim(),
      ]),
  );
  const blob = fields.get("blobendpoint");
  if (blob !== undefined && blob !== "") {
    const url = /^https?:\/\//i.test(blob) ? URL.parse(blob) : null;
    if (url === null) {
      throw new DatabaseError(
        "HM2015",
        `the connection string in ${variableName ?? "storage.connection_string_env"} for cloud storage source "${name}" sets BlobEndpoint to a value that is not an http:// or https:// URL`,
        "write BlobEndpoint with its scheme, such as BlobEndpoint=https://<account>.blob.core.windows.net",
      );
    }
    return [`${url.hostname}:${url.port || (url.protocol === "http:" ? "80" : "443")}`];
  }
  const account = fields.get("accountname") ?? "";
  const suffix = fields.get("endpointsuffix") || "core.windows.net";
  const port = fields.get("defaultendpointsprotocol")?.toLowerCase() === "http" ? "80" : "443";
  return [`${account}.blob.${suffix}:${port}`];
}

const redact = (text: string, secrets: string[]) =>
  secrets.filter((s) => s !== "").reduce((out, secret) => out.split(secret).join("***"), text);

interface Session {
  secrets: string[];
  refused: readonly string[];
  upstreamFailures: readonly string[];
  ambient?: AmbientCredentials;
  network?: NetworkSettings;
  reading?: string;
}

const AZURE_REFUSALS = new Set([
  "AuthorizationPermissionMismatch",
  "AuthorizationFailure",
  "AuthenticationFailed",
  "NoAuthenticationInformation",
  "InvalidAuthenticationInfo",
]);

const AZURE_MISSING = new Set(["BlobNotFound", "ContainerNotFound", "ResourceNotFound"]);

const EXPIRED =
  /ExpiredToken|TokenExpired|RequestExpired|token (has |is )?expired|Lifetime validation failed/i;

function storageError(
  name: string,
  source: RemoteSource,
  error: unknown,
  session: Session,
  now: () => Date,
) {
  if (error instanceof DatabaseError) {
    return new DatabaseError(error.code, redact(error.message, session.secrets), error.help);
  }
  const { refused, secrets, ambient } = session;
  const failed = session.upstreamFailures[0];
  if (failed !== undefined) {
    return new DatabaseError(
      "HM2056",
      redact(
        `cannot read ${source.path} for source "${name}" through the proxy: ${failed}`,
        secrets,
      ),
      "check the proxy's address, user and password in HTTPS_PROXY (or http_proxy for an http:// store), that it lets this machine CONNECT to the store, or list the store's host in NO_PROXY",
    );
  }
  const outside = refused[0];
  if (outside?.includes("/")) {
    return new DatabaseError(
      "HM2015",
      `cannot read ${source.path} for source "${name}": the store sent the request on to ${outside}, outside the source's bucket, and Hatchmark reads only that bucket`,
    );
  }
  if (refused.length > 0) {
    return new DatabaseError(
      "HM2015",
      `cannot read ${source.path} for source "${name}": the store sent the request on to ${refused[0]}, and Hatchmark reaches only the configured endpoint`,
      "set storage.endpoint to the host that serves the bucket",
    );
  }
  const message = redact(error instanceof Error ? error.message : String(error), secrets);
  const text = message.split("\n")[0] ?? "";
  const sent = [source.path, session.reading ?? ""]
    .filter((sentPath) => sentPath !== "")
    .sort((x, y) => y.length - x.length);
  const pathless =
    sent
      .reduce((rest, sentPath) => rest.split(sentPath).join(""), message)
      .replace(/'[a-z][a-z0-9+.-]*:\/\/[^']*'/gi, "''")
      .split("\n")[0] ?? "";
  const reasonAt = pathless.indexOf("Reason Phrase:");
  const beforeReason = reasonAt < 0 ? pathless : pathless.slice(0, reasonAt);
  if (
    ambient !== undefined &&
    (EXPIRED.test(beforeReason) || (ambient.expires !== undefined && now() >= ambient.expires))
  ) {
    return new DatabaseError(
      "HM2055",
      `the credentials from ${ambient.description} expired${ambient.expires !== undefined ? ` at ${ambient.expires.toISOString()}` : ""} while source "${name}" was read from ${source.path}: ${text}`,
      "run the command again for fresh credentials; for downloads that take longer than the credentials last, raise the role's session duration or set max_age so fewer runs download",
    );
  }
  const azure = /failed with (?:code '([A-Za-z]+)', |([A-Za-z]+) )$/.exec(beforeReason);
  const azureCode = azure?.[1] ?? azure?.[2];
  const refusal = () =>
    new DatabaseError(
      "HM2048",
      ambient !== undefined
        ? `cloud storage refused to list or read ${source.path} for source "${name}" with the credentials from ${ambient.description}: ${text}`
        : `cloud storage refused to list or read ${source.path} for source "${name}": ${text}`,
      `${
        ambient !== undefined
          ? "check that this identity may list and read this path, and the region and endpoint"
          : "check that the variables named in storage hold a key that may list and read this path, and the region and endpoint"
      }${azureCode === "AuthorizationFailure" ? "; the storage account's firewall and network rules must also allow this machine" : ""}`,
    );
  const missing = () =>
    new DatabaseError(
      "HM2048",
      `no object in cloud storage matches ${source.path} for source "${name}"`,
      "check the bucket and the path; a glob such as s3://bucket/orders/*.parquet must match at least one object",
    );
  if (azureCode !== undefined) {
    if (AZURE_REFUSALS.has(azureCode)) return refusal();
    if (AZURE_MISSING.has(azureCode)) return missing();
    return new DatabaseError("HM2015", `cannot read ${source.path} for source "${name}": ${text}`);
  }
  const transportError = /^(azure|az):/.test(source.path)
    ? (/Original error message: '(.*)'\s*$/.exec(pathless)?.[1] ?? "").replace(
        /[a-z]+:\/\/\S+/gi,
        "",
      )
    : "";
  if (
    /\bSSL\b|\bTLS\b|certificate/i.test(pathless.replace(/'[^']*'/g, "")) ||
    /\bSSL\b|\bTLS\b|certificate/i.test(transportError)
  ) {
    const caFile = session.network?.caFile;
    return new DatabaseError(
      "HM2056",
      `cannot read ${source.path} for source "${name}": the store's certificate does not verify: ${text}`,
      caFile !== undefined
        ? `the certificate bundle in HATCHMARK_CA_FILE (${caFile}) replaces the system's trusted roots; it must hold the authority that signed the store's certificate, or your proxy's when it inspects TLS`
        : "when the store or a TLS-inspecting proxy uses a private certificate authority, set HATCHMARK_CA_FILE to a PEM file with that authority (and the public roots, if other hosts need them)",
    );
  }
  const region = source.storage.region ?? "us-east-1";
  if (
    /^s3:/.test(source.path) &&
    (source.storage.endpoint === undefined || GLOBAL_S3.test(source.storage.endpoint)) &&
    /\bHTTP 301\b|PermanentRedirect/.test(beforeReason)
  ) {
    return new DatabaseError(
      "HM2048",
      `cannot read ${source.path} for source "${name}": the bucket is not in region ${region}, and the store asked for its own region's endpoint: ${text}`,
      "set storage.region to the bucket's region",
    );
  }
  if (
    /\b(401|403)\b|Forbidden|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|AuthenticationFailed/i.test(
      beforeReason,
    )
  ) {
    return refusal();
  }
  if (/No files found|\b404\b|NoSuchKey|NoSuchBucket|Not Found/i.test(beforeReason))
    return missing();
  return new DatabaseError("HM2015", `cannot read ${source.path} for source "${name}": ${text}`);
}

const PROXY_EXCLUSIONS = ["NO_PROXY", "no_proxy"] as const;

const azureBundle = {
  holders: 0,
  caFile: undefined as string | undefined,
  previous: {} as Record<string, string | undefined>,
  waiting: [] as (() => void)[],
};

const restore = (name: string, previous: string | undefined) => {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
};

/**
 * Holds libcurl's environment for one Azure read: reads with the same bundle (or none) run
 * together, a read with another one waits until they have all released, and the last release
 * restores CURL_CA_INFO, NO_PROXY and no_proxy.
 */
export async function holdAzureEnvironment(caFile: string | undefined): Promise<() => void> {
  while (azureBundle.holders > 0 && azureBundle.caFile !== caFile) {
    await new Promise<void>((resolve) => azureBundle.waiting.push(resolve));
  }
  if (azureBundle.holders === 0) {
    azureBundle.previous = Object.fromEntries(
      ["CURL_CA_INFO", ...PROXY_EXCLUSIONS].map((name) => [name, process.env[name]]),
    );
    azureBundle.caFile = caFile;
    // DuckDB's azure extension takes a certificate bundle only from libcurl's CURL_CA_INFO, and
    // libcurl skips the egress guard set as the secret's HTTP_PROXY for hosts NO_PROXY names.
    if (caFile !== undefined) process.env.CURL_CA_INFO = caFile;
    holdProxyExclusions({
      NO_PROXY: azureBundle.previous.NO_PROXY,
      no_proxy: azureBundle.previous.no_proxy,
    });
    for (const name of PROXY_EXCLUSIONS) process.env[name] = HELD_PROXY_EXCLUSION;
  }
  azureBundle.holders += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    azureBundle.holders -= 1;
    if (azureBundle.holders > 0) return;
    for (const [name, previous] of Object.entries(azureBundle.previous)) restore(name, previous);
    for (const wake of azureBundle.waiting.splice(0)) wake();
  };
}

async function linkLocalDestination(egress: string[]): Promise<string | undefined> {
  for (const destination of egress) {
    const host = destination
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "")
      .replace(/^\[|\]$/g, "");
    if (isLinkLocal(host)) return destination;
    const addresses = await lookup(host, { all: true }).catch(() => []);
    if (addresses.some((a) => isLinkLocal(a.address))) return destination;
  }
  return undefined;
}

async function openStorage(
  name: string,
  source: RemoteSource,
  env: Readonly<Record<string, string | undefined>>,
  now: () => Date,
): Promise<{ connection: DuckDBConnection; session: Session; close(): Promise<void> }> {
  const network = networkSettings(env);
  const ambient =
    source.storage.credentials === "ambient"
      ? await sourceCredentials(name, source, env, network)
      : undefined;
  const { extension, secrets: own, egress } = secretOf(name, source, env, "", ambient);
  const secrets = [...own, ...network.secrets];
  const metadata = await linkLocalDestination(egress);
  if (metadata !== undefined) {
    throw new DatabaseError(
      "HM2015",
      `cannot read ${source.path} for source "${name}": its store would be reached at ${metadata}, a link-local address where cloud metadata services answer, and Hatchmark never reads a store there`,
      "set storage.endpoint, or the connection string's BlobEndpoint, to the host that serves the bucket",
    );
  }
  const instance = await DuckDBInstance.create(":memory:", isolated);
  const connection = await instance.connect();
  let guard: EgressGuard | undefined;
  let releaseBundle = () => {};
  const close = async () => {
    connection.closeSync();
    instance.closeSync();
    await guard?.close();
    releaseBundle();
  };
  const session: Session = {
    secrets,
    refused: [],
    upstreamFailures: [],
    network,
    ...(ambient !== undefined ? { ambient } : {}),
  };
  try {
    try {
      await installExtension(connection, extension, network);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      throw new DatabaseError(
        "HM2044",
        `cannot load DuckDB's ${extension} extension for source "${name}": ${text}`,
        /signature/i.test(text)
          ? `the cached ${extension} extension fails DuckDB's signature check: delete it under ~/.duckdb/extensions and run again to download a signed copy`
          : `DuckDB downloads the ${extension} extension once from extensions.duckdb.org; let this machine reach it`,
      );
    }
    guard = await startEgressGuard(egress, network.proxies, { blockLinkLocal: true });
    session.refused = guard.refused;
    session.upstreamFailures = guard.upstreamFailures;
    await connection.run(`SET http_proxy = ${sqlText(guard.proxy)}`);
    await connection.run("SET http_proxy_username = ''");
    await connection.run("SET http_proxy_password = ''");
    if (extension === "httpfs") {
      await connection.run("SET httpfs_client_implementation = 'httplib'");
      await connection.run("SET enable_server_cert_verification = true");
      if (network.caFile !== undefined) {
        await connection.run(`SET ca_cert_file = ${sqlText(network.caFile)}`);
      }
    } else {
      releaseBundle = await holdAzureEnvironment(network.caFile);
      if (network.caFile !== undefined) {
        await connection.run("SET azure_transport_option_type = 'curl'");
      }
    }
    await connection.run(secretOf(name, source, env, guard.proxy, ambient).statement);
    if (extension === "httpfs") await connection.run("CALL enable_logging('HTTP')");
    await connection.run("SET lock_configuration = true");
    return { connection, session, close };
  } catch (error) {
    await close();
    throw storageError(name, source, error, session, now);
  }
}

async function list(connection: DuckDBConnection, file: string): Promise<Listing[]> {
  const reader = await connection.runAndReadAll(
    "SELECT filename, size, epoch_ms(last_modified) FROM read_blob($hm_path)",
    { hm_path: file },
  );
  return reader
    .getRows()
    .map((row) => ({ key: String(row[0]), size: String(row[1]), modified: String(row[2]) }))
    .sort((a, b) => utf8Order(a.key, b.key));
}

const localName = (index: number, key: string) => {
  const base = key.slice(key.lastIndexOf("/") + 1);
  const dot = base.indexOf(".");
  return `${String(index + 1).padStart(6, "0")}${dot < 0 ? "" : base.slice(dot)}`;
};

const HIVE_FILE = "__hm_hive_file";

// DuckDB reads hive partitions from the whole path of each file, its folders above the download included,
// so it detects the partitions of placeholder files laid out as the objects' keys, one folder per object.
async function hiveColumns(
  connection: DuckDBConnection,
  relation: string,
  listing: Listing[],
): Promise<{ columns: string; join: string }> {
  const columns = (await connection.runAndReadAll(`DESCRIBE SELECT * FROM ${relation}`))
    .getRows()
    .map((row) => String(row[0]))
    .filter((column) => column !== HIVE_FILE && quote(column) !== ORDINAL);
  const hive = await ownScratch(await mkdtemp(path.join(tmpdir(), "hatchmark-hive-")));
  const root = hive.dir;
  try {
    if (root.includes("=")) throw new Error(`the temporary directory ${root} has = in its path`);
    const probe = path.join(root, "probe.parquet");
    await connection.run(`COPY (SELECT 1 AS "__hm_probe") TO ${sqlText(probe)} (FORMAT parquet)`);
    const files: string[] = [];
    for (const [i, object] of listing.entries()) {
      const folders = object.key
        .replace(/^[a-z0-9]+:\/\/[^/]*\//i, "")
        .split("/")
        .slice(0, -1)
        .map((folder) => (folder === "." || folder === ".." ? "_" : folder));
      const file = path.join(root, String(i + 1), ...folders, "p.parquet");
      await mkdir(path.dirname(file), { recursive: true });
      await copyFile(probe, file);
      files.push(file);
    }
    const list = `[${files.map(sqlText).join(", ")}]`;
    const read = `[${files.map((file) => sqlText(literalGlob(file))).join(", ")}]`;
    const partitions = (
      await connection.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet(${read}, filename = '__hm_probe_file')`,
      )
    )
      .getRows()
      .map((row) => String(row[0]))
      .filter((name) => name !== "__hm_probe" && name !== "__hm_probe_file");
    if (partitions.length === 0) return { columns: columns.map(quote).join(", "), join: "" };
    await connection.run(
      `CREATE TEMP TABLE "__hm_hive" AS SELECT list_position(${list}, "__hm_probe_file") AS ${quote(HIVE_FILE)}, * EXCLUDE ("__hm_probe", "__hm_probe_file") FROM read_parquet(${read}, filename = '__hm_probe_file')`,
    );
    const overridden = new Set<string>();
    const selected = columns.map((column) => {
      const partition = partitions.find((p) => p.toLowerCase() === column.toLowerCase());
      if (partition === undefined) return `"__hm_data".${quote(column)}`;
      overridden.add(partition);
      return `"__hm_hive".${quote(partition)} AS ${quote(column)}`;
    });
    const added = partitions
      .filter((p) => !overridden.has(p))
      .map((p) => `"__hm_hive".${quote(p)}`);
    return {
      columns: [...selected, ...added].join(", "),
      join: ` JOIN "__hm_hive" USING (${quote(HIVE_FILE)})`,
    };
  } finally {
    await hive.remove();
  }
}

export function createRemoteStore(options: {
  root: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The directory that stands in for .hatchmark in the project; from env when absent. */
  state?: string;
  readOnly?: boolean;
  now?: () => Date;
}): RemoteStore {
  const { root } = options;
  const state = options.state ?? stateDir(root, options.env);
  const env = operatorEnvironment(options.env);
  const now = options.now ?? (() => new Date());
  const absolute = (relative: string) => copyPath(root, state, relative);
  const temporaryScratch = `.hatchmark/tmp/hatchmark-remote-${randomUUID()}`;
  const temporary = `${temporaryScratch}/copies`;
  const fetched = new Map<string, Promise<DatabaseCopy>>();
  let ownedTemporary: Promise<Scratch> | undefined;
  const ownTemporary = () => {
    ownedTemporary ??= ownScratch(absolute(temporaryScratch), [absolute(temporary)]);
    return ownedTemporary;
  };

  const describe = async (file: string) => {
    const instance = await DuckDBInstance.create(":memory:", isolated);
    const connection = await instance.connect();
    try {
      const reader = await connection.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet(${sqlText(literalGlob(absolute(file)))})`,
      );
      return reader.getRows().map((row) => ({ name: String(row[0]), type: String(row[1]) }));
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  };

  const toCopy = async (file: string, meta: Meta, origin: DatabaseCopy["origin"]) => ({
    file,
    stored_at: meta.stored_at,
    columns: await describe(file),
    decimals: [],
    origin,
  });

  const convert = async (
    name: string,
    source: RemoteSource,
    dir: string,
    target: string,
    listing: Listing[],
  ) => {
    const instance = await DuckDBInstance.create(":memory:", isolated);
    const connection = await instance.connect();
    try {
      await connection.run("SET preserve_insertion_order = true");
      const { storage: _storage, max_age: _maxAge, ...local } = source;
      const loaded = await loadSource(
        connection,
        name,
        { ...local, path: `${dir}/*` },
        path.join(dir, "*"),
        { fileIndex: HIVE_FILE },
      );
      const hive = await hiveColumns(connection, loaded.relation, listing);
      await connection.run(
        `COPY (SELECT ${hive.columns} FROM ${loaded.relation} AS "__hm_data"${hive.join} ORDER BY "__hm_data".${ORDINAL}) TO ${sqlText(target)} (FORMAT parquet)`,
      );
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  };

  const fetch = async (name: string, source: RemoteSource): Promise<DatabaseCopy> => {
    const key = createHash("sha256")
      .update(canonicalJson({ format: FORMAT, source: { ...source, max_age: null } }))
      .digest("hex");
    const relative = options.readOnly
      ? `${temporary}/${name}.parquet`
      : `${DATABASE_DIR}/${name}.r${key.slice(0, 32)}.parquet`;
    const metaFile = `${absolute(relative)}.json`;
    const meta = await readFile(metaFile, "utf8")
      .then((text) => JSON.parse(text) as Meta)
      .catch(() => undefined);
    const known = meta?.format === FORMAT && meta.key === key ? meta : undefined;
    const limit = maxAgeMs(source);
    if (source.storage.credentials === "ambient") assertAmbientAllowed(name, networkSettings(env));
    if (known?.settled && limit !== undefined) {
      const age = now().getTime() - Date.parse(known.stored_at);
      if (age >= 0 && age < limit) return toCopy(relative, known, "cached");
    }
    const storage = await openStorage(name, source, env, now);
    const downloadDir = absolute(`.hatchmark/tmp/hatchmark-remote-${randomUUID()}`);
    const scratch = path.join(downloadDir, "files");
    let downloads: Scratch | undefined;
    try {
      const listing = await list(storage.connection, source.path);
      const listedAt = now();
      if (listing.length === 0) throw new Error("No files found that match the pattern");
      const seen = known !== undefined && sameListing(known.listing, listing);
      const observed = seen ? known.observed_at : listedAt.toISOString();
      const store = await storeTime(storage.connection);
      const settled =
        store !== undefined
          ? listing.every((object) => Number(object.modified) < store - RACY_MS)
          : listedAt.getTime() - Date.parse(observed) >= RACY_MS;
      if (known?.settled && seen) {
        const renewed = { ...known, stored_at: now().toISOString() };
        await writeFile(metaFile, JSON.stringify(renewed));
        return toCopy(relative, renewed, "cached");
      }
      downloads = await ownScratch(downloadDir, [scratch]);
      for (const [i, object] of listing.entries()) {
        storage.session.reading = object.key;
        const reader = await storage.connection.runAndReadAll(
          "SELECT content FROM read_blob($hm_path)",
          { hm_path: object.key },
        );
        delete storage.session.reading;
        const content = reader.getRows()[0]?.[0];
        const bytes = content instanceof DuckDBBlobValue ? content.bytes : undefined;
        if (bytes === undefined || String(bytes.length) !== object.size) {
          throw new DatabaseError(
            "HM2049",
            `${object.key} of source "${name}" changed while it was downloaded`,
            "run the command again once the writer has finished",
          );
        }
        await writeFile(path.join(scratch, localName(i, object.key)), bytes);
      }
      if (!sameListing(listing, await list(storage.connection, source.path))) {
        throw new DatabaseError(
          "HM2049",
          `the objects matching ${source.path} for source "${name}" changed while they were downloaded`,
          "run the command again once the writer has finished",
        );
      }
      const final = absolute(relative);
      if (options.readOnly) await ownTemporary();
      else await mkdir(path.dirname(final), { recursive: true });
      const fresh = `${final}.${randomUUID()}.tmp`;
      try {
        await convert(name, source, scratch, fresh, listing);
        await rename(fresh, final);
      } catch (error) {
        await rm(fresh, { force: true });
        throw error;
      }
      const stored: Meta = {
        format: FORMAT,
        key,
        stored_at: now().toISOString(),
        listing,
        observed_at: observed,
        settled,
      };
      await writeFile(metaFile, JSON.stringify(stored));
      if (!options.readOnly) {
        const dir = path.dirname(final);
        for (const other of await readdir(dir)) {
          const copy = other.replace(/\.json$/, "");
          if (
            copy.startsWith(`${name}.r`) &&
            copy.endsWith(".parquet") &&
            path.join(dir, copy) !== final
          ) {
            await rm(path.join(dir, other), { force: true });
          }
        }
      }
      return toCopy(relative, stored, "database");
    } catch (error) {
      throw storageError(name, source, error, storage.session, now);
    } finally {
      await storage.close();
      await downloads?.remove();
    }
  };

  return {
    copy(name, source) {
      const existing = fetched.get(name);
      if (existing !== undefined) return existing;
      const loading = fetch(name, source);
      fetched.set(name, loading);
      return loading;
    },
    async close() {
      await (await ownedTemporary?.catch(() => undefined))?.remove();
    },
  };
}
