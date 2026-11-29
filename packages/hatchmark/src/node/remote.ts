import { createHash, randomUUID } from "node:crypto";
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
import { DATABASE_DIR, type DatabaseCopy, DatabaseError } from "./database.js";
import { loadSource } from "./duckdb.js";
import { type EgressGuard, startEgressGuard } from "./egress.js";

const FORMAT = 1;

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
  /** Every object was last modified well before the listing, so the listing would show a rewrite. */
  settled: boolean;
}

// Stores list modification times to the second, so a rewrite of the same size within that second
// lists the same: an object modified this close to its listing is downloaded again next time, like
// git's racily clean index entries.
const RACY_MS = 5_000;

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
): { statement: string; extension: string; secrets: string[]; egress: string[] } {
  const match = /^([a-z0-9]+):\/\/([^/]+)\//.exec(source.path);
  const scheme = match?.[1] ?? "";
  const scope = sqlText(`${scheme}://${match?.[2] ?? ""}`);
  const storage = source.storage;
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
  const keyId = variable(name, env, storage.key_id_env, "storage.key_id_env");
  const secret = variable(name, env, storage.secret_env, "storage.secret_env");
  const gcs = scheme === "gcs" || scheme === "gs";
  const fields = [
    `TYPE ${gcs ? "gcs" : "s3"}`,
    "PROVIDER config",
    `KEY_ID ${sqlText(keyId)}`,
    `SECRET ${sqlText(secret)}`,
    "SESSION_TOKEN ''",
    `REGION ${sqlText(storage.region ?? (gcs ? "auto" : "us-east-1"))}`,
    `ENDPOINT ${sqlText(storage.endpoint ?? (gcs ? "storage.googleapis.com" : "s3.amazonaws.com"))}`,
    `URL_STYLE ${sqlText(storage.url_style ?? (gcs ? "path" : "vhost"))}`,
    `USE_SSL ${storage.use_ssl === false ? "false" : "true"}`,
    `SCOPE ${scope}`,
  ];
  const endpoint = (storage.endpoint ?? (gcs ? "storage.googleapis.com" : "s3.amazonaws.com"))
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "");
  const port = /:\d+$/.test(endpoint) ? "" : storage.use_ssl === false ? ":80" : ":443";
  const bucket = match?.[2] ?? "";
  return {
    statement: `CREATE SECRET hm_source (${fields.join(", ")})`,
    extension: "httpfs",
    secrets: [keyId, secret],
    egress: [
      storage.url_style === "vhost" || (storage.url_style === undefined && !gcs)
        ? `${bucket}.${endpoint}${port}`
        : `${endpoint}${port}/${bucket}`,
    ],
  };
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
  secrets.reduce((out, secret) => out.split(secret).join("***"), text);

function storageError(
  name: string,
  source: RemoteSource,
  error: unknown,
  secrets: string[],
  refused: readonly string[] = [],
) {
  if (error instanceof DatabaseError) return error;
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
  const text =
    redact(error instanceof Error ? error.message : String(error), secrets).split("\n")[0] ?? "";
  if (
    /\b(401|403)\b|Forbidden|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|AuthenticationFailed/i.test(
      text,
    )
  ) {
    return new DatabaseError(
      "HM2048",
      `cloud storage refused to list or read ${source.path} for source "${name}": ${text}`,
      "check that the variables named in storage hold a key that may list and read this path, and the region and endpoint",
    );
  }
  if (/No files found|\b404\b|NoSuchKey|NoSuchBucket|Not Found/i.test(text)) {
    return new DatabaseError(
      "HM2048",
      `no object in cloud storage matches ${source.path} for source "${name}"`,
      "check the bucket and the path; a glob such as s3://bucket/orders/*.parquet must match at least one object",
    );
  }
  return new DatabaseError("HM2015", `cannot read ${source.path} for source "${name}": ${text}`);
}

async function openStorage(
  name: string,
  source: RemoteSource,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{
  connection: DuckDBConnection;
  secrets: string[];
  refused: readonly string[];
  close(): Promise<void>;
}> {
  const { extension, secrets, egress } = secretOf(name, source, env, "");
  const instance = await DuckDBInstance.create(":memory:", isolated);
  const connection = await instance.connect();
  let guard: EgressGuard | undefined;
  const close = async () => {
    connection.closeSync();
    instance.closeSync();
    await guard?.close();
  };
  try {
    try {
      await connection.run(`INSTALL ${extension}`);
      await connection.run(`LOAD ${extension}`);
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
    guard = await startEgressGuard(egress);
    await connection.run(`SET http_proxy = ${sqlText(guard.proxy)}`);
    await connection.run("SET http_proxy_username = ''");
    await connection.run("SET http_proxy_password = ''");
    if (extension === "httpfs")
      await connection.run("SET httpfs_client_implementation = 'httplib'");
    await connection.run(secretOf(name, source, env, guard.proxy).statement);
    await connection.run("SET lock_configuration = true");
    return { connection, secrets, refused: guard.refused, close };
  } catch (error) {
    await close();
    throw storageError(name, source, error, secrets);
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
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-hive-"));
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
    const partitions = (
      await connection.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet(${list}, filename = '__hm_probe_file')`,
      )
    )
      .getRows()
      .map((row) => String(row[0]))
      .filter((name) => name !== "__hm_probe" && name !== "__hm_probe_file");
    if (partitions.length === 0) return { columns: columns.map(quote).join(", "), join: "" };
    await connection.run(
      `CREATE TEMP TABLE "__hm_hive" AS SELECT list_position(${list}, "__hm_probe_file") AS ${quote(HIVE_FILE)}, * EXCLUDE ("__hm_probe", "__hm_probe_file") FROM read_parquet(${list}, filename = '__hm_probe_file')`,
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
    await rm(root, { recursive: true, force: true });
  }
}

export function createRemoteStore(options: {
  root: string;
  env: Readonly<Record<string, string | undefined>>;
  readOnly?: boolean;
  now?: () => Date;
}): RemoteStore {
  const { root } = options;
  const env = { ...options.env };
  const now = options.now ?? (() => new Date());
  const absolute = (relative: string) => path.join(root, ...relative.split("/"));
  const temporary = `.hatchmark/tmp/remote-${randomUUID()}`;
  const fetched = new Map<string, Promise<DatabaseCopy>>();
  let wroteTemporary = false;

  const describe = async (file: string) => {
    const instance = await DuckDBInstance.create(":memory:", isolated);
    const connection = await instance.connect();
    try {
      const reader = await connection.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet(${sqlText(absolute(file))})`,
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
        HIVE_FILE,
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
    if (known?.settled && limit !== undefined) {
      const age = now().getTime() - Date.parse(known.stored_at);
      if (age >= 0 && age < limit) return toCopy(relative, known, "cached");
    }
    const storage = await openStorage(name, source, env);
    const scratch = absolute(`.hatchmark/tmp/remote-${randomUUID()}`);
    try {
      const listedAt = now().getTime();
      const listing = await list(storage.connection, source.path);
      if (listing.length === 0) throw new Error("No files found that match the pattern");
      const settled = listing.every((object) => Number(object.modified) < listedAt - RACY_MS);
      if (known?.settled && sameListing(known.listing, listing)) {
        const renewed = { ...known, stored_at: now().toISOString() };
        await writeFile(metaFile, JSON.stringify(renewed));
        return toCopy(relative, renewed, "cached");
      }
      await mkdir(scratch, { recursive: true });
      for (const [i, object] of listing.entries()) {
        const reader = await storage.connection.runAndReadAll(
          "SELECT content FROM read_blob($hm_path)",
          { hm_path: object.key },
        );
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
      if (options.readOnly) wroteTemporary = true;
      await mkdir(path.dirname(final), { recursive: true });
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
      throw storageError(name, source, error, storage.secrets, storage.refused);
    } finally {
      await storage.close();
      await rm(scratch, { recursive: true, force: true });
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
      if (wroteTemporary) await rm(absolute(temporary), { recursive: true, force: true });
    },
  };
}
