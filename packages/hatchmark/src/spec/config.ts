import type { PaletteName } from "@hatchmark/render/theme.js";
import paletteTokens from "@hatchmark/render/themes/palettes.json" with { type: "json" };
import { z } from "zod";
import {
  type Anchors,
  columnName,
  currencyCode,
  customIssue,
  DEFAULT_ANCHORS,
  GLOB_CHARACTERS,
  identifier,
  monthDay,
  schemaRef,
  weekday,
} from "./common.js";
import { filterSchema } from "./metric.js";

const relativePath = z
  .string()
  .min(1)
  .refine(
    (p) => !p.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(p) && !p.split(/[\\/]/).includes(".."),
    {
      error: "must be a path inside the project, relative to hatchmark.yaml",
    },
  );

export type { PaletteName };

/** The curated colour palettes a project can pick with palette in hatchmark.yaml. */
export const PALETTE_NAMES = ["bluebell", ...Object.keys(paletteTokens.palettes)] as [
  "bluebell",
  ...Exclude<PaletteName, "bluebell">[],
];

/** Other names palette in hatchmark.yaml accepts, each read as the palette it maps to. */
export const PALETTE_ALIASES: Readonly<Record<string, PaletteName>> = { default: "bluebell" };

const AREA_LOCATION = /^[A-Za-z][\w+-]*(\/[\w+-]+)+$/;

/**
 * The zone Intl resolves name to, which is how current names (Asia/Kathmandu, Europe/Kyiv) and
 * their aliases (Asia/Katmandu, utc) are told apart from unknown ones: Intl.supportedValuesOf
 * lists only one name per zone, often the legacy one on Node.
 */
function resolveZone(name: string): string | undefined {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

const isAreaLocation = (zone: string) => AREA_LOCATION.test(zone) && !zone.startsWith("Etc/");

/**
 * Area/Location replacements suggested for POSIX-style names and common abbreviations, which
 * some ICU builds resolve to themselves rather than to an Area/Location zone.
 */
const SUGGESTED_ZONES: Record<string, string> = {
  CST6CDT: "America/Chicago",
  EST5EDT: "America/New_York",
  MST7MDT: "America/Denver",
  PST8PDT: "America/Los_Angeles",
  CET: "Europe/Brussels",
  EET: "Europe/Athens",
  MET: "Europe/Brussels",
  WET: "Europe/Lisbon",
  EST: "America/Panama",
  MST: "America/Phoenix",
  HST: "Pacific/Honolulu",
  CST: "America/Chicago",
  PST: "America/Los_Angeles",
};

function zoneProblem(name: string): string | undefined {
  const zone = resolveZone(name);
  const named = name.toUpperCase() === "UTC" || AREA_LOCATION.test(name);
  if (zone !== undefined && named && (zone === "UTC" || isAreaLocation(zone))) return undefined;
  const example = "use an IANA Area/Location name, such as America/New_York, or UTC";
  if (zone === undefined) return `unknown time zone ${JSON.stringify(name)}; ${example}`;
  const suggested = isAreaLocation(zone) ? zone : SUGGESTED_ZONES[name.toUpperCase()];
  return suggested !== undefined
    ? `${JSON.stringify(name)} is not an IANA Area/Location time zone; use ${JSON.stringify(suggested)}`
    : `${JSON.stringify(name)} is not an IANA Area/Location time zone; ${example}`;
}

/**
 * An IANA time zone by its Area/Location name or UTC, or an alias of one (Asia/Kathmandu,
 * Asia/Katmandu, Etc/UTC, utc), parsed to the one name Intl resolves it to. POSIX rule names
 * (CST6CDT), abbreviations (CST, IST) and fixed offsets (Etc/GMT+5) are refused.
 */
export const timeZone = z
  .string()
  .refine((name) => zoneProblem(name) === undefined, {
    error: (issue) => zoneProblem(String(issue.input)),
  })
  .transform((name) => resolveZone(name) as string);

const freshnessSchema = z
  .union([
    z.strictObject({
      column: columnName.meta({ description: "Use the latest value of this column instead." }),
    }),
    z.strictObject({
      lag: z.union([
        z.strictObject({ days: z.number().int().min(1).max(366) }),
        z.strictObject({ hours: z.number().int().min(1).max(8784) }),
      ]),
    }),
    z.strictObject({
      through: z.union([z.literal("as_of"), z.iso.date()]).meta({
        description: '"as_of": complete whenever the build runs; a date: complete through it.',
      }),
    }),
  ])
  .meta({
    description:
      "How complete the source is. Default: through its latest timestamp, or through the whole latest date of a date column.",
  });

const sourceTestSchema = z
  .strictObject({
    name: z.string().min(1).optional(),
    rows: z
      .strictObject({
        min: z.number().int().min(0).optional().meta({ description: "Fewest rows allowed." }),
        max: z.number().int().min(0).optional().meta({ description: "Most rows allowed." }),
      })
      .superRefine((r, ctx) => {
        if (r.min === undefined && r.max === undefined) {
          ctx.addIssue(customIssue("HM3001", ["min"], 'row bounds need "min", "max" or both'));
        } else if (r.min !== undefined && r.max !== undefined && r.min > r.max) {
          ctx.addIssue(customIssue("HM3005", ["max"], '"max" is below "min"'));
        }
      })
      .meta({ description: "Inclusive bounds on the number of rows.", minProperties: 1 }),
    where: z
      .array(filterSchema)
      .optional()
      .meta({ description: "Count only the rows that match." }),
  })
  .meta({
    id: "SourceTest",
    description: "A row-count check that hatchmark test runs against the data.",
  });
export type SourceTest = z.infer<typeof sourceTestSchema>;

const sourceTests = z
  .array(sourceTestSchema)
  .optional()
  .meta({ description: "Row-count checks that hatchmark test runs against the data." });

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
  error:
    "must be the name of an environment variable, such as SHOP_DATABASE_URL; the connection string itself never goes in hatchmark.yaml",
});

const maxAge = z
  .union([
    z.strictObject({ minutes: z.number().int().min(1).max(527040) }),
    z.strictObject({ hours: z.number().int().min(1).max(8784) }),
    z.strictObject({ days: z.number().int().min(1).max(366) }),
  ])
  .meta({
    description:
      "Reuse the local copy of the rows while it is younger than this. Default: build fetches the rows on every run, and dev once per session.",
  });

const REMOTE_URL = /^(s3|gcs|gs|azure|az):\/\/[^/\s]+\/[^\s]*[^/\s]$/;

/** Whether a file source's path names an object in cloud storage rather than a project file. */
export function isRemotePath(file: string): boolean {
  return /^[a-z0-9]+:\/\//.test(file);
}

/** The suffixes of the files beside a DuckDB or SQLite source that its engine reads with it. */
export function sourceCompanions(source: FileSource): string[] {
  if (source.type === "duckdb") return [".wal"];
  return source.type === "sqlite" ? ["-wal", "-shm", "-journal"] : [];
}

/** A file source in the project whose path DuckDB would read as a glob (HM2016). */
export function isLocalGlob(source: FileSource): boolean {
  return GLOB_CHARACTERS.test(source.path) && !isRemotePath(source.path);
}

const sourcePath = z.preprocess(
  (p) => (typeof p === "string" ? p.replace(/^[A-Za-z0-9]+(?=:\/\/)/, (s) => s.toLowerCase()) : p),
  z.union([
    relativePath,
    z.string().regex(REMOTE_URL, {
      error:
        'must be a path inside the project, or an object or glob in cloud storage such as "s3://bucket/orders/*.parquet" (s3, gcs or azure)',
    }),
  ]),
);

/** Where an S3 source with credentials: ambient may find credentials on the machine. */
export const AWS_CREDENTIAL_SOURCES = ["env", "web_identity", "container", "instance"] as const;
/** Where an Azure source with credentials: ambient may find credentials on the machine. */
export const AZURE_CREDENTIAL_SOURCES = ["env", "workload_identity", "managed_identity"] as const;

const storageSchema = z
  .strictObject({
    credentials: z.literal("ambient").optional().meta({
      description:
        'S3 or Azure: "ambient" uses the credentials the machine provides, such as an instance or task role, instead of variables named here.',
    }),
    chain: z
      .array(z.enum([...AWS_CREDENTIAL_SOURCES, ...AZURE_CREDENTIAL_SOURCES]))
      .min(1)
      .optional()
      .meta({
        description:
          "With credentials: ambient, where to look, in order. S3: env, web_identity, container, instance (default web_identity, container, instance). Azure: env, workload_identity, managed_identity (default workload_identity, managed_identity).",
      }),
    account: z
      .string()
      .regex(/^[a-z0-9]{3,24}$/, {
        error: "must be an Azure storage account name, such as shopdata",
      })
      .optional()
      .meta({ description: "Azure with credentials: ambient: the storage account name." }),
    key_id_env: envName.optional().meta({
      description:
        "S3 or GCS: the environment variable that holds the access key id (HMAC key for GCS).",
    }),
    secret_env: envName.optional().meta({
      description: "S3 or GCS: the environment variable that holds the secret access key.",
    }),
    connection_string_env: envName.optional().meta({
      description: "Azure: the environment variable that holds the storage connection string.",
    }),
    region: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .optional()
      .meta({ description: "S3 region. Default us-east-1." }),
    endpoint: z
      .string()
      .regex(/^[A-Za-z0-9.-]+(:\d+)?$/)
      .optional()
      .meta({
        description: "host[:port] of an S3-compatible store, such as Cloudflare R2. Default AWS.",
      }),
    url_style: z
      .enum(["vhost", "path"])
      .optional()
      .meta({ description: 'Default "vhost"; "path" for most S3-compatible stores.' }),
    use_ssl: z.boolean().optional().meta({ description: "Default true." }),
  })
  .meta({
    description:
      "How to reach a cloud storage path: the names of the environment variables that hold its credentials, never the credentials themselves, or credentials: ambient.",
  });

const remoteOptions = {
  storage: storageSchema.optional(),
  max_age: maxAge.optional(),
};

const remoteRules = (
  source: { path: string; storage?: z.infer<typeof storageSchema> | undefined; max_age?: unknown },
  ctx: z.RefinementCtx,
) => {
  if (!isRemotePath(source.path)) {
    if (source.storage !== undefined)
      ctx.addIssue(
        customIssue("HM3001", ["storage"], "storage applies only to a cloud storage path"),
      );
    if (source.max_age !== undefined)
      ctx.addIssue(
        customIssue("HM3001", ["max_age"], "max_age applies only to a cloud storage path"),
      );
    return;
  }
  const azure = /^(azure|az):/.test(source.path);
  const s = source.storage;
  if (s?.credentials === "ambient") {
    ambientRules(source.path, s, ctx);
    return;
  }
  if (s?.chain !== undefined)
    ctx.addIssue(
      customIssue("HM3001", ["storage", "chain"], "chain applies only with credentials: ambient"),
    );
  if (s?.account !== undefined)
    ctx.addIssue(
      customIssue(
        "HM3001",
        ["storage", "account"],
        "account applies only with credentials: ambient; a connection string names its account",
      ),
    );
  if (s === undefined) {
    ctx.addIssue(
      customIssue(
        "HM3001",
        ["storage"],
        azure
          ? "a cloud storage path needs storage.connection_string_env, or credentials: ambient with storage.account"
          : "a cloud storage path needs storage.key_id_env and storage.secret_env, or credentials: ambient on an s3 path",
      ),
    );
    return;
  }
  if (
    azure
      ? s.connection_string_env === undefined
      : s.key_id_env === undefined || s.secret_env === undefined
  ) {
    ctx.addIssue(
      customIssue(
        "HM3001",
        ["storage"],
        azure
          ? "an azure path needs storage.connection_string_env"
          : "an s3 or gcs path needs storage.key_id_env and storage.secret_env",
      ),
    );
  }
};
function ambientRules(path: string, s: z.infer<typeof storageSchema>, ctx: z.RefinementCtx) {
  const azure = /^(azure|az):/.test(path);
  if (/^(gcs|gs):/.test(path)) {
    ctx.addIssue(
      customIssue(
        "HM3001",
        ["storage", "credentials"],
        "a gcs path reads only an HMAC key: DuckDB cannot use Google's application default credentials, so name the key in storage.key_id_env and storage.secret_env",
      ),
    );
    return;
  }
  for (const field of ["key_id_env", "secret_env", "connection_string_env"] as const) {
    if (s[field] !== undefined)
      ctx.addIssue(
        customIssue(
          "HM3001",
          ["storage", field],
          `${field} names a credential variable, which credentials: ambient replaces; keep one of them`,
        ),
      );
  }
  if (azure && s.account === undefined)
    ctx.addIssue(
      customIssue(
        "HM3001",
        ["storage"],
        "an azure path with credentials: ambient needs storage.account, the storage account name",
      ),
    );
  if (!azure && s.url_style === "path" && s.use_ssl !== false)
    ctx.addIssue(
      customIssue(
        "HM3001",
        ["storage", "url_style"],
        "an s3 path with credentials: ambient over HTTPS needs url_style: vhost: with path-style URLs the bucket sits inside the encrypted request, so Hatchmark could not keep the machine's identity to this source's bucket",
      ),
    );
  if (!azure && s.url_style !== "path" && s.use_ssl !== false && /^s3:\/\/[^/]*\./.test(path))
    ctx.addIssue(
      customIssue(
        "HM3001",
        ["storage", "credentials"],
        "an s3 bucket whose name has a dot is read with path-style URLs, so over HTTPS the bucket sits inside the encrypted request and Hatchmark could not keep the machine's identity to this source's bucket; name the credential variables in storage.key_id_env and storage.secret_env instead",
      ),
    );
  if (!azure && s.account !== undefined)
    ctx.addIssue(
      customIssue("HM3001", ["storage", "account"], "account applies only to an azure path"),
    );
  const allowed: readonly string[] = azure ? AZURE_CREDENTIAL_SOURCES : AWS_CREDENTIAL_SOURCES;
  for (const [i, item] of (s.chain ?? []).entries()) {
    if (!allowed.includes(item))
      ctx.addIssue(
        customIssue(
          "HM3001",
          ["storage", "chain", i],
          `${item} is not a credential source for ${azure ? "an azure" : "an s3"} path; use ${allowed.join(", ")}`,
        ),
      );
    else if (s.chain?.indexOf(item) !== i)
      ctx.addIssue(customIssue("HM3001", ["storage", "chain", i], `${item} is listed twice`));
  }
}

const fileSourceOptions = {
  tests: sourceTests,
  snapshot: columnName.optional().meta({
    description:
      "The source is a full snapshot per value of this date column; metrics on it must not sum over time.",
  }),
  freshness: freshnessSchema.optional(),
  timezone: timeZone.optional().meta({
    description: "Time zone of timestamps without an offset. Default UTC.",
  }),
};

const csvSource = z
  .strictObject({
    type: z.literal("csv"),
    path: sourcePath,
    ...fileSourceOptions,
    ...remoteOptions,
    delimiter: z
      .string()
      .length(1)
      .optional()
      .meta({ description: 'Field delimiter. Default ",".' }),
    header: z
      .boolean()
      .optional()
      .meta({ description: "Whether the first row holds column names. Default true." }),
  })
  .superRefine(remoteRules);

const parquetSource = z
  .strictObject({
    type: z.literal("parquet"),
    path: sourcePath,
    ...fileSourceOptions,
    ...remoteOptions,
  })
  .superRefine(remoteRules);

const jsonSource = z
  .strictObject({
    type: z.literal("json"),
    path: sourcePath,
    ...fileSourceOptions,
    ...remoteOptions,
    format: z
      .enum(["array", "ndjson"])
      .optional()
      .meta({ description: 'An array of objects, or one object per line. Default "array".' }),
  })
  .superRefine(remoteRules);

const tableName = z.string().regex(/^[^."'`\\\s]+(\.[^."'`\\\s]+)?$/, {
  error: 'must be a table name, or schema.table, such as "orders" or "public.orders"',
});

const databaseOptions = {
  env: envName.meta({
    description:
      "The environment variable that holds the connection string, such as SHOP_DATABASE_URL.",
  }),
  table: tableName.optional().meta({
    description: "The table or view to read, as name or schema.name. Set table or query.",
  }),
  query: z.string().min(1).optional().meta({
    description: "A SELECT the database runs, in its own SQL dialect. Set table or query.",
  }),
  max_age: maxAge.optional(),
  ...fileSourceOptions,
};

const readCopy = {
  window: "only the columns the project reads (default)",
  copy: "every column, so editing metrics never refetches",
};

const databaseFile = relativePath.refine((p) => !isRemotePath(p.toLowerCase()), {
  error:
    "must be a database file inside the project; duckdb and sqlite sources can't read cloud storage",
});

const duckdbSource = z
  .strictObject({
    type: z.literal("duckdb"),
    path: databaseFile,
    table: tableName.meta({
      description: "The table or view to read, as name or schema.name; without a schema, main.",
    }),
    ...fileSourceOptions,
  })
  .meta({ description: "A table or view in a DuckDB database file in the project." });

const sqliteSource = z
  .strictObject({
    type: z.literal("sqlite"),
    path: databaseFile,
    table: tableName.meta({ description: "The table or view to read from the SQLite file." }),
    ...fileSourceOptions,
  })
  .meta({ description: "A table or view in a SQLite database file in the project." });

const postgresSource = z
  .strictObject({
    type: z.literal("postgres"),
    ...databaseOptions,
    read: z
      .enum(["window", "copy", "aggregate"])
      .optional()
      .meta({
        description: `How the source is read. "window": a local copy of ${readCopy.window}. "copy": a local copy of ${readCopy.copy}. "aggregate": each query that is exact in PostgreSQL runs there and only its result is fetched; the others run on a window copy.`,
      }),
  })
  .meta({ description: "A table or query in a PostgreSQL database." });

const mysqlSource = z
  .strictObject({
    type: z.literal("mysql"),
    ...databaseOptions,
    read: z
      .enum(["window", "copy"])
      .optional()
      .meta({
        description: `How much of the source the local copy holds. "window": ${readCopy.window}. "copy": ${readCopy.copy}.`,
      }),
  })
  .meta({ description: "A table or query in a MySQL or MariaDB database." });

const sqlserverSource = z
  .strictObject({
    type: z.literal("sqlserver"),
    ...databaseOptions,
    read: z
      .enum(["window", "copy"])
      .optional()
      .meta({
        description: `How much of the source the local copy holds. "window": ${readCopy.window}. "copy": ${readCopy.copy}.`,
      }),
  })
  .meta({ description: "A table or query in a Microsoft SQL Server or Azure SQL database." });

const bigquerySource = z
  .strictObject({
    type: z.literal("bigquery"),
    ...databaseOptions,
    env: envName.meta({
      description:
        "The environment variable that holds the credential: a path to a service account key, external account or authorized user JSON file, that JSON itself, or an OAuth access token, such as BIGQUERY_CREDENTIALS.",
    }),
    project: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.:-]*[a-z0-9]$/, {
        error: 'must be a Google Cloud project ID, such as "acme-analytics"',
      })
      .meta({
        description:
          "The Google Cloud project that runs the queries and holds the table's dataset.",
      }),
    table: z
      .string()
      .regex(/^[A-Za-z0-9_]+\.[^.`"'\\\s]+$/, {
        error: 'must be dataset.table, such as "sales.orders"',
      })
      .optional()
      .meta({
        description: "The table or view to read, as dataset.table in project. Set table or query.",
      }),
    query: z.string().min(1).optional().meta({
      description:
        "A GoogleSQL SELECT that BigQuery runs; name tables as dataset.table or project.dataset.table. Set table or query.",
    }),
    location: z
      .string()
      .regex(/^[A-Za-z0-9-]+$/, { error: 'must be a BigQuery location, such as "US" or "EU"' })
      .optional()
      .meta({ description: 'Where the queries run: the dataset\'s location. Default "US".' }),
    read: z
      .enum(["window", "copy"])
      .optional()
      .meta({
        description: `How much of the source the local copy holds. "window": ${readCopy.window}. "copy": ${readCopy.copy}.`,
      }),
  })
  .meta({ description: "A table, view or query in Google BigQuery." });

const posthogHost = z
  .string()
  .refine(
    (text) => {
      const url = URL.parse(text);
      return (
        url !== null &&
        (url.protocol === "https:" || url.protocol === "http:") &&
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        url.hash === "" &&
        !text.includes("?") &&
        !text.includes("#")
      );
    },
    { error: 'must be the URL of a PostHog instance, such as "https://us.posthog.com"' },
  )
  .refine((text) => !/\.i\.posthog\.com$/i.test(URL.parse(text)?.hostname ?? ""), {
    error:
      'is PostHog\'s ingestion host, which does not answer queries; use "https://us.posthog.com" or "https://eu.posthog.com"',
  });

const snowflakeAccount = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/, {
  error: 'must be a Snowflake account identifier, such as "acme-analytics" or "xy12345.us-east-1"',
});

const snowflakeIdentifier = z.string().regex(/^[^"'`\\\s;]+$/, {
  error: "must be a Snowflake identifier without quotes or spaces",
});

const snowflakeTableName = z.string().regex(/^[^."'`\\\s;]+(\.[^."'`\\\s;]+){0,2}$/, {
  error:
    'must be table, schema.table or database.schema.table, such as "orders" or "PUBLIC.ORDERS"',
});

const snowflakeHost = z.string().refine(
  (text) => {
    const url = URL.parse(text);
    return (
      url !== null &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      !text.includes("?") &&
      !text.includes("#")
    );
  },
  {
    error:
      'must be the URL of a Snowflake endpoint, such as "https://acme-analytics.snowflakecomputing.com"',
  },
);

const snowflakeSource = z
  .strictObject({
    type: z.literal("snowflake"),
    ...databaseOptions,
    env: envName.meta({
      description:
        "The environment variable that holds the credential: a path to a PEM private key or JSON credential file, or the PEM private key or JSON itself, such as SNOWFLAKE_PRIVATE_KEY.",
    }),
    account: snowflakeAccount.meta({
      description:
        'The Snowflake account identifier, such as "acme-analytics" or "xy12345.us-east-1".',
    }),
    user: snowflakeIdentifier.optional().meta({
      description:
        "The Snowflake login user for key-pair authentication. Optional when the credential JSON in env includes user.",
    }),
    warehouse: snowflakeIdentifier.optional().meta({
      description: "The Snowflake virtual warehouse that runs the queries.",
    }),
    database: snowflakeIdentifier.optional().meta({
      description: "The default Snowflake database for unqualified table names.",
    }),
    schema: snowflakeIdentifier.optional().meta({
      description: "The default Snowflake schema for unqualified table names.",
    }),
    role: snowflakeIdentifier.optional().meta({
      description: "The Snowflake role used for the session.",
    }),
    host: snowflakeHost.optional().meta({
      description:
        "Custom Snowflake endpoint URL (for example PrivateLink). Default: https://<account>.snowflakecomputing.com.",
    }),
    table: snowflakeTableName.optional().meta({
      description:
        "The table or view to read, as table, schema.table or database.schema.table. Set table or query.",
    }),
    query: z.string().min(1).optional().meta({
      description: "A Snowflake SQL SELECT that Snowflake runs. Set table or query.",
    }),
    read: z
      .enum(["window", "copy"])
      .optional()
      .meta({
        description: `How much of the source the local copy holds. "window": ${readCopy.window}. "copy": ${readCopy.copy}.`,
      }),
  })
  .meta({ description: "A table, view or query in Snowflake." });

const posthogSource = z
  .strictObject({
    type: z.literal("posthog"),
    env: envName.meta({
      description:
        "The environment variable that holds a PostHog personal API key with the Query Read scope, such as POSTHOG_API_KEY.",
    }),
    host: posthogHost.optional().meta({
      description:
        'The PostHog instance: "https://us.posthog.com" (default), "https://eu.posthog.com", or the URL of a self-hosted instance.',
    }),
    project: z
      .number()
      .int()
      .positive()
      .meta({ description: "The id of the PostHog project, from its project settings." }),
    query: z.string().min(1).meta({
      description:
        "A HogQL SELECT that PostHog runs, returning fewer than 50,000 rows, such as daily counts of an event.",
    }),
    max_age: maxAge.optional(),
    ...fileSourceOptions,
  })
  .meta({ description: "The result of a HogQL query in PostHog." });

const stripeHost = z.string().refine(
  (text) => {
    const url = URL.parse(text);
    return (
      url !== null &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" &&
      url.password === "" &&
      (url.pathname === "/" || url.pathname === "") &&
      !text.includes("?") &&
      !text.includes("#")
    );
  },
  { error: 'must be the origin of the Stripe API, such as "https://api.stripe.com"' },
);

/** The tables a stripe source may name in table, and that its query may read. */
export const STRIPE_TABLES = [
  "customers",
  "products",
  "prices",
  "subscriptions",
  "subscription_items",
  "invoices",
  "invoice_lines",
  "invoice_items",
  "charges",
  "refunds",
  "balance_transactions",
  "mrr_segments",
  "mrr_daily",
  "mrr_movements",
] as const;

export type StripeTable = (typeof STRIPE_TABLES)[number];

const stripeTableName = z.enum(STRIPE_TABLES);

const stripeSource = z
  .strictObject({
    type: z.literal("stripe"),
    env: envName.meta({
      description:
        "The environment variable that holds a Stripe restricted API key with read access, such as STRIPE_API_KEY.",
    }),
    table: stripeTableName.optional().meta({
      description:
        "The synced table to read, such as subscriptions, invoice_lines or mrr_segments. Set table or query.",
    }),
    query: z.string().min(1).optional().meta({
      description:
        "A DuckDB SELECT over the synced tables, such as a join of charges and customers. Set table or query.",
    }),
    host: stripeHost.optional().meta({
      description:
        'The Stripe API origin. Default "https://api.stripe.com"; set it only for a server that answers as Stripe does, such as stripe-mock.',
    }),
    max_age: maxAge.optional(),
    ...fileSourceOptions,
  })
  .meta({
    description: "A table synced from a Stripe account, or a query over the synced tables.",
  });

const lookupSchema = z
  .strictObject({
    table: identifier.meta({ description: "A file source to join onto the base table." }),
    key: z
      .record(columnName, columnName)
      .refine((k) => Object.keys(k).length > 0, { error: "needs at least one column pair" })
      .meta({
        minProperties: 1,
        description: "Base column to lookup column, such as {subscription: id}.",
      }),
    asof: z
      .strictObject({
        column: columnName.meta({ description: "The lookup table's date or timestamp column." }),
        at: z.string().min(1).meta({
          description:
            'A base time column, or "$evaluation" for the instant a point-in-time metric is read at.',
        }),
      })
      .optional()
      .meta({
        description:
          "Pick the latest lookup row on or before an instant among rows with an equal key.",
      }),
  })
  .meta({
    description:
      "A many-to-one join: each base row gets at most one lookup row, so sums never multiply.",
  });

const lookupSource = z
  .strictObject({
    type: z.literal("lookup"),
    from: identifier.meta({ description: "The base file source." }),
    lookups: z.array(lookupSchema).min(1),
    freshness: freshnessSchema.optional(),
  })
  .meta({
    description:
      "The base source with other sources joined on; their columns read as <table>.<column>.",
  });

export const sourceSchema = z
  .discriminatedUnion("type", [
    csvSource,
    parquetSource,
    jsonSource,
    duckdbSource,
    sqliteSource,
    postgresSource,
    mysqlSource,
    sqlserverSource,
    bigquerySource,
    snowflakeSource,
    posthogSource,
    stripeSource,
    lookupSource,
  ])
  .meta({
    id: "Source",
    description:
      "A table read from a file in the project or from a database, or a lookup over others.",
  });
export type Source = z.infer<typeof sourceSchema>;
/** A source that reads rows itself: a file or a database table. */
export type TableSource = Exclude<Source, { type: "lookup" }>;
export type FileSource = Extract<
  Source,
  { type: "csv" | "parquet" | "json" | "duckdb" | "sqlite" }
>;
export type DatabaseSource = Extract<
  Source,
  { type: "postgres" | "mysql" | "sqlserver" | "bigquery" | "snowflake" | "posthog" | "stripe" }
>;
/** A CSV, Parquet or JSON source whose path is in cloud storage. */
export type RemoteSource = Extract<Source, { type: "csv" | "parquet" | "json" }> & {
  storage: NonNullable<Extract<Source, { type: "csv" }>["storage"]>;
};

export function isRemoteSource(source: Source | undefined): source is RemoteSource {
  return (
    (source?.type === "csv" || source?.type === "parquet" || source?.type === "json") &&
    isRemotePath(source.path) &&
    source.storage !== undefined
  );
}

export function isDatabaseSource(source: Source | undefined): source is DatabaseSource {
  return (
    source?.type === "postgres" ||
    source?.type === "mysql" ||
    source?.type === "sqlserver" ||
    source?.type === "bigquery" ||
    source?.type === "snowflake" ||
    source?.type === "posthog" ||
    source?.type === "stripe"
  );
}

export function isFileSource(source: Source | undefined): source is FileSource {
  return (
    source?.type === "csv" ||
    source?.type === "parquet" ||
    source?.type === "json" ||
    source?.type === "duckdb" ||
    source?.type === "sqlite"
  );
}
export type LookupSource = Extract<Source, { type: "lookup" }>;

/**
 * The sources as queries read them: tests do not change what a query reads, so they are left out of
 * plans, query ids and the build cache.
 */
export function planningSources(sources: Readonly<Record<string, Source>>): Record<string, Source> {
  return Object.fromEntries(
    Object.entries(sources).map(([name, source]) => {
      if (source.type === "lookup") return [name, source];
      const { tests: _, ...rest } = source;
      return [name, rest as Source];
    }),
  );
}

/** The row-count tests of a source; a lookup source has none. */
export function testsOfSource(source: Source | undefined): SourceTest[] {
  return source === undefined || source.type === "lookup" ? [] : (source.tests ?? []);
}

function isLocale(tag: string): boolean {
  try {
    return (
      Intl.getCanonicalLocales(tag)[0] === tag &&
      Intl.NumberFormat.supportedLocalesOf(tag).length === 1
    );
  } catch {
    return false;
  }
}

/**
 * The defaults `hatchmark init` writes. Every field but currency is required in hatchmark.yaml so
 * a reader sees what will happen without knowing the defaults; a missing field gets a safe fix that
 * adds the value below.
 */
export const PROJECT_DEFAULTS = {
  version: 1,
  dataDir: "data",
  metricsDir: "metrics",
  dashboardsDir: "dashboards",
  outDir: "dist",
  locale: "en-US",
  currency: "USD",
  timezone: "UTC",
  telemetry: true,
  sources: {},
} as const;

const navPage = z.union([
  z.string().min(1).meta({ description: "Name of a dashboard or report, such as sales." }),
  z.strictObject({
    page: z.string().min(1).meta({ description: "Name of a dashboard or report." }),
    label: z
      .string()
      .min(1)
      .optional()
      .meta({ description: "Name shown in the navigation. Default: the page's title." }),
  }),
]);

export const navSchema = z
  .array(
    z.union([
      navPage,
      z.strictObject({
        group: z.string().min(1).meta({ description: "Heading shown above the group's pages." }),
        pages: z.array(navPage).min(1),
      }),
    ]),
  )
  .meta({
    description:
      "Order, groups and names of the pages in the navigation. Pages left out follow at the end, in their usual order. Default: every dashboard, then every report.",
  });
export type NavConfig = z.infer<typeof navSchema>;

export const projectConfigSchema = z
  .strictObject({
    $schema: schemaRef.optional(),
    version: z.literal(1).meta({ description: "Spec format version." }),
    name: z.string().min(1).optional().meta({
      description:
        "Project name, shown above each page title and in the browser tab. Without it, pages lead with their own title.",
    }),
    dataDir: relativePath.meta({ description: "Directory holding data files." }),
    metricsDir: relativePath.meta({ description: "Directory holding metrics/<name>.yaml files." }),
    dashboardsDir: relativePath.meta({
      description: "Directory holding dashboards/<name>.yaml files.",
    }),
    segmentsDir: relativePath.optional().meta({
      description:
        'Directory holding segments/<name>.yaml files. Optional until a project has segments; default "segments".',
    }),
    outDir: relativePath.meta({ description: "Build output directory." }),
    locale: z
      .string()
      .refine(isLocale, {
        error: "must be a supported BCP 47 locale tag in canonical form, such as en-US",
      })
      .meta({ description: "Locale for number and date formatting." }),
    currency: currencyCode.default(PROJECT_DEFAULTS.currency).meta({
      description: "Default currency for currency-formatted metrics that set none. Default USD.",
    }),
    timezone: timeZone.meta({ description: "Time zone that dates are bucketed in." }),
    anchors: z
      .strictObject({
        week: weekday
          .optional()
          .meta({ description: "First day of a week bucket. Default monday." }),
        quarter: monthDay.optional().meta({
          description: "Where quarters begin, such as 02-01. Default: the year anchor.",
        }),
        year: monthDay.optional().meta({
          description:
            "Where years begin, such as 02-01 for a year from February 1. Default 01-01.",
        }),
      })
      .optional()
      .meta({
        description:
          "Where week, quarter and year buckets begin. A fiscal year is a year anchor; a week start is the week anchor.",
      }),
    palette: z
      .preprocess(
        (name) =>
          typeof name === "string" && Object.hasOwn(PALETTE_ALIASES, name)
            ? PALETTE_ALIASES[name]
            : name,
        z.enum(PALETTE_NAMES),
      )
      .optional()
      .meta({
        enum: [...PALETTE_NAMES, ...Object.keys(PALETTE_ALIASES)],
        description: `Colour palette: series colours, group families, map ramps and the accent. One of ${PALETTE_NAMES.join(", ")}; "default" is another name for bluebell. Default bluebell.`,
      }),
    brand: z
      .strictObject({
        logo: relativePath
          .refine((p) => p.toLowerCase().endsWith(".svg"), { error: "must be an .svg file" })
          .meta({
            description:
              "SVG file shown before the project name in the page header, in place of the accent square. Drawn 20 px tall.",
          }),
      })
      .optional()
      .meta({ description: "Brand assets shown in the page header." }),
    nav: navSchema.optional(),
    telemetry: z.boolean().meta({
      description:
        "Allow anonymous usage data from this project. false turns it off for everyone who runs Hatchmark here; true leaves it to each person's own setting.",
    }),
    sources: z
      .record(identifier, sourceSchema)
      .meta({ description: "Tables by name. Metrics refer to these names in their table field." }),
    query: z
      .strictObject({
        columns: z
          .record(identifier, z.union([z.literal("all"), z.array(columnName).min(1)]))
          .optional()
          .meta({
            description:
              'Columns of each source that metric queries may group and filter by, beyond the ones the project already shows (every column a dashboard groups, splits, maps or filters by, and every column a segment or a metric filters on). "all" opens every column of the source.',
          }),
      })
      .optional()
      .meta({
        description:
          "What metric queries (hatchmark query and agent tools) may read. Dashboards are not affected.",
      }),
  })
  .superRefine((c, ctx) => {
    for (const name of Object.keys(c.query?.columns ?? {})) {
      if (c.sources[name] === undefined) {
        ctx.addIssue(
          customIssue("HM3007", ["query", "columns", name], `"${name}" is not a source in sources`),
        );
      }
    }
    for (const [name, source] of Object.entries(c.sources)) {
      if (!isDatabaseSource(source) || source.type === "posthog") continue;
      if (source.table !== undefined && source.query !== undefined) {
        ctx.addIssue(
          customIssue(
            "HM3007",
            ["sources", name, "query"],
            'use either "table" or "query", not both',
          ),
        );
      } else if (source.table === undefined && source.query === undefined) {
        ctx.addIssue(
          customIssue(
            "HM3001",
            ["sources", name],
            `database source "${name}" needs "table" (a table or view) or "query" (a SELECT)`,
          ),
        );
      }
    }
    const { quarter, year } = c.anchors ?? {};
    if (quarter !== undefined && year !== undefined) {
      const months = (m: string) => Number(m.slice(0, 2));
      const aligned =
        quarter.slice(3) === year.slice(3) && (months(quarter) - months(year) + 12) % 3 === 0;
      if (!aligned) {
        ctx.addIssue(
          customIssue(
            "HM3007",
            ["anchors", "quarter"],
            `quarters starting ${quarter} don't divide years starting ${year}; use a date 0, 3, 6 or 9 months after it`,
          ),
        );
      }
    }
  })
  .meta({ title: "Hatchmark project config (hatchmark.yaml)" });

export type ProjectConfig = z.infer<typeof projectConfigSchema>;

/** The project's bucket anchors, with the defaults filled in; quarters follow the year. */
export function projectAnchors(config: Pick<ProjectConfig, "anchors"> | undefined): Anchors {
  const year = config?.anchors?.year ?? DEFAULT_ANCHORS.year;
  return {
    week: config?.anchors?.week ?? DEFAULT_ANCHORS.week,
    quarter: config?.anchors?.quarter ?? year,
    year,
  };
}
