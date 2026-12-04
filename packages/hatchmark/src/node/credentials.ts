import { readFile } from "node:fs/promises";
import { Agent, request } from "node:http";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { createGunzip } from "node:zlib";
import type {
  AWS_CREDENTIAL_SOURCES,
  AZURE_CREDENTIAL_SOURCES,
  RemoteSource,
} from "../spec/index.js";
import { DatabaseError } from "./database.js";
import { directAgent, type EgressGuard, startEgressGuard } from "./egress.js";
import { caBundle, type NetworkSettings, proxyProblem } from "./network.js";

type AwsSource = (typeof AWS_CREDENTIAL_SOURCES)[number];
type AzureSource = (typeof AZURE_CREDENTIAL_SOURCES)[number];

/** The sources tried when a source sets credentials: ambient without a chain: the machine's own identity. */
export const DEFAULT_AWS_CHAIN: readonly AwsSource[] = ["web_identity", "container", "instance"];
export const DEFAULT_AZURE_CHAIN: readonly AzureSource[] = [
  "workload_identity",
  "managed_identity",
];

/** Credentials found on the machine. description names where they came from and never holds a secret. */
export type AmbientCredentials = {
  description: string;
  expires?: Date;
  /** Every value that must never appear in a message. */
  secrets: string[];
} & (
  | { cloud: "aws"; keyId: string; secret: string; token: string }
  | { cloud: "azure"; token: string }
);

type Env = Readonly<Record<string, string | undefined>>;

export interface Reply {
  status: number;
  body: string;
  headers: import("node:http").IncomingHttpHeaders;
}

export const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

export interface Call {
  url: URL;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

class Unavailable {
  constructor(readonly reason: string) {}
}

type Attempt = (call: (c: Call) => Promise<Reply>) => Promise<AmbientCredentials | Unavailable>;

interface Plan {
  source: string;
  endpoints: URL[];
  direct?: boolean;
  attempt: Attempt;
}

const value = (env: Env, name: string) => {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
};

export const authority = (url: URL) =>
  `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`.toLowerCase();

const IMDS_TIMEOUT_MS = 1_000;
const IMDS_TOKEN_TIMEOUT_MS = 5_000;
const IMDS_SHARE_MS = 60_000;
const IMDS_EXPIRY_MARGIN_MS = 60_000;
const TOKEN_TIMEOUT_MS = 10_000;
const STORAGE_SCOPE = "https://storage.azure.com/";

const unreachable = (error: unknown) =>
  error instanceof Error && (error as { unreachable?: boolean }).unreachable === true;

function failure(
  name: string,
  source: string,
  text: string,
  secrets: string[] = [],
): DatabaseError {
  return new DatabaseError(
    "HM2053",
    redact(`cannot get ambient credentials for source "${name}" from ${source}: ${text}`, secrets),
    "check the machine's identity and its permissions, or name another source in storage.chain",
  );
}

const redact = (text: string, secrets: string[]) =>
  secrets.filter((s) => s.length >= 4).reduce((out, s) => out.split(s).join("***"), text);

/** Sends one request through an egress guard, with the bundle of HATCHMARK_CA_FILE for HTTPS. */
export function sendThrough(guard: EgressGuard, ca: string | undefined) {
  const [guardHost = "127.0.0.1", guardPort = "0"] = guard.proxy.split(":");
  return (call: Call): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const timeoutMs = call.timeoutMs ?? TOKEN_TIMEOUT_MS;
      const { url } = call;
      const headers = {
        ...(call.headers ?? {}),
        host: url.host,
        ...(call.body !== undefined
          ? { "content-length": String(Buffer.byteLength(call.body)) }
          : {}),
      };
      const maxBytes = call.maxBytes ?? MAX_RESPONSE_BYTES;
      let done = false;
      const settle = (error: Error, isUnreachable: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(Object.assign(error, { unreachable: isUnreachable }));
      };
      const timer = setTimeout(() => {
        settle(new Error(`no answer from ${url.host} within ${timeoutMs / 1000} s`), true);
        pending?.destroy();
      }, timeoutMs);
      let pending: { destroy(): void } | undefined;
      const collect = (res: import("node:http").IncomingMessage) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        const gzipped = res.headers["content-encoding"]?.toLowerCase() === "gzip";
        const gunzip = gzipped ? createGunzip({ maxOutputLength: maxBytes }) : undefined;
        const stream = gunzip !== undefined ? res.pipe(gunzip) : res;
        const failSize = () => {
          gunzip?.destroy();
          res.destroy();
          settle(new Error(`response from ${url.host} exceeded ${maxBytes} bytes`), false);
        };
        stream.on("data", (chunk: Buffer) => {
          if (done) return;
          bytes += chunk.length;
          if (bytes > maxBytes) {
            failSize();
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () => {
          if (done) return;
          try {
            const body = Buffer.concat(chunks, bytes).toString("utf8");
            done = true;
            clearTimeout(timer);
            resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
          } catch (error) {
            settle(error instanceof Error ? error : new Error(String(error)), false);
          }
        });
        stream.on("error", (error) => {
          res.destroy();
          settle(
            (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
              ? new Error(`response from ${url.host} exceeded ${maxBytes} bytes`)
              : error,
            false,
          );
        });
        if (gunzip !== undefined) {
          res.on("error", (error) => {
            gunzip.destroy();
            settle(error, false);
          });
        }
      };
      if (url.protocol === "http:") {
        const req = request(
          {
            agent: directAgent,
            host: guardHost,
            port: Number(guardPort),
            method: call.method ?? "GET",
            path: url.href,
            headers,
          },
          (res) => {
            if (res.statusCode === 403 && guard.refused.length > 0) {
              clearTimeout(timer);
              settle(
                new Error(`Hatchmark does not reach ${authority(url)} for this source`),
                false,
              );
              res.resume();
              return;
            }
            if (res.statusCode === 502 && guard.upstreamFailures.length > 0) {
              clearTimeout(timer);
              settle(new Error(guard.upstreamFailures.at(-1) ?? "the proxy failed"), false);
              res.resume();
              return;
            }
            collect(res);
          },
        );
        pending = req;
        req.on("error", (error) => {
          clearTimeout(timer);
          settle(error, true);
        });
        req.end(call.body);
        return;
      }
      const tunnel = request({
        agent: directAgent,
        host: guardHost,
        port: Number(guardPort),
        method: "CONNECT",
        path: authority(url),
        headers: { host: authority(url) },
      });
      pending = tunnel;
      tunnel.on("error", (error) => {
        clearTimeout(timer);
        settle(error, true);
      });
      tunnel.on("connect", (res, socket) => {
        if (res.statusCode !== 200) {
          clearTimeout(timer);
          socket.destroy();
          settle(
            new Error(
              guard.upstreamFailures.at(-1) ??
                (guard.refused.length > 0
                  ? `Hatchmark does not reach ${authority(url)} for this source`
                  : `the tunnel to ${authority(url)} failed with ${res.statusCode}`),
            ),
            guard.upstreamFailures.length === 0 && guard.refused.length === 0,
          );
          return;
        }
        const tls = tlsConnect({
          socket,
          servername: isIP(url.hostname) === 0 ? url.hostname : undefined,
          ...(ca !== undefined ? { ca } : {}),
        });
        pending = tls;
        tls.on("error", (error) => {
          clearTimeout(timer);
          settle(error, false);
        });
        const req = request(
          {
            agent: Object.assign(new Agent(), { createConnection: () => tls }),
            method: call.method ?? "GET",
            path: `${url.pathname}${url.search}`,
            headers,
          },
          collect,
        );
        req.on("error", (error) => {
          clearTimeout(timer);
          settle(error, false);
        });
        req.end(call.body);
      });
      tunnel.end();
    });
}

const identifier = (text: string | undefined) =>
  text !== undefined && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(text) ? text : undefined;

const xmlField = (xml: string, field: string) =>
  new RegExp(`<${field}>([^<]*)</${field}>`).exec(xml)?.[1]?.trim();

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const field = (json: Record<string, unknown> | undefined, key: string) => {
  const v = json?.[key];
  return typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : undefined;
};

function awsKeys(
  name: string,
  description: string,
  json: Record<string, unknown> | undefined,
  extra: string[] = [],
): AmbientCredentials {
  const keyId = field(json, "AccessKeyId");
  const secret = field(json, "SecretAccessKey");
  const token = field(json, "Token") ?? "";
  if (keyId === undefined || secret === undefined) {
    throw failure(name, description, "the answer holds no access key", extra);
  }
  const expiration = field(json, "Expiration");
  return {
    cloud: "aws",
    description,
    keyId,
    secret,
    token,
    ...(expiration !== undefined && !Number.isNaN(Date.parse(expiration))
      ? { expires: new Date(expiration) }
      : {}),
    secrets: [keyId, secret, token, ...extra].filter((s) => s !== ""),
  };
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|\[::1\]|localhost)$/i;
const CONTAINER_HOSTS = /^(169\.254\.170\.2|169\.254\.170\.23|\[fd00:ec2::23\])$/i;

function awsPlan(name: string, source: AwsSource, env: Env, region: string): Plan | Unavailable {
  switch (source) {
    case "env": {
      const keyId = value(env, "AWS_ACCESS_KEY_ID");
      const secret = value(env, "AWS_SECRET_ACCESS_KEY");
      if (keyId === undefined || secret === undefined) {
        return new Unavailable("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not both set");
      }
      const token = value(env, "AWS_SESSION_TOKEN") ?? "";
      return {
        source,
        endpoints: [],
        attempt: async () => ({
          cloud: "aws",
          description: `AWS_ACCESS_KEY_ID${token !== "" ? ", AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN" : " and AWS_SECRET_ACCESS_KEY"} in the environment`,
          keyId,
          secret,
          token,
          secrets: [keyId, secret, token].filter((s) => s !== ""),
        }),
      };
    }
    case "web_identity": {
      const file = value(env, "AWS_WEB_IDENTITY_TOKEN_FILE");
      const role = value(env, "AWS_ROLE_ARN");
      if (file === undefined || role === undefined) {
        return new Unavailable("AWS_WEB_IDENTITY_TOKEN_FILE and AWS_ROLE_ARN are not both set");
      }
      const sts = URL.parse(
        value(env, "AWS_ENDPOINT_URL_STS") ?? `https://sts.${region}.amazonaws.com`,
      );
      if (sts === null || (sts.protocol !== "https:" && sts.protocol !== "http:")) {
        throw failure(name, "web identity", "AWS_ENDPOINT_URL_STS is not an http(s) URL");
      }
      const description = `the web identity token in ${file} for role ${role}`;
      return {
        source,
        endpoints: [sts],
        attempt: async (call) => {
          const identity = await readFile(file, "utf8").catch((error: Error) => {
            throw failure(name, description, `cannot read the token file: ${error.message}`);
          });
          const token = identity.trim();
          const body = new URLSearchParams({
            Action: "AssumeRoleWithWebIdentity",
            Version: "2011-06-15",
            RoleArn: role,
            RoleSessionName: value(env, "AWS_ROLE_SESSION_NAME") ?? `hatchmark-${Date.now()}`,
            WebIdentityToken: token,
          }).toString();
          const reply = await call({
            url: new URL("/", sts),
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/xml",
            },
            body,
          }).catch((error: Error) => {
            throw failure(name, description, `STS at ${sts.host}: ${error.message}`, [token]);
          });
          if (reply.status !== 200) {
            const code = identifier(xmlField(reply.body, "Code"));
            throw failure(
              name,
              description,
              `STS refused the token with ${reply.status}${code !== undefined ? ` ${code}` : ""}`,
              [token],
            );
          }
          return awsKeys(
            name,
            description,
            {
              AccessKeyId: xmlField(reply.body, "AccessKeyId"),
              SecretAccessKey: xmlField(reply.body, "SecretAccessKey"),
              Token: xmlField(reply.body, "SessionToken"),
              Expiration: xmlField(reply.body, "Expiration"),
            },
            [token],
          );
        },
      };
    }
    case "container": {
      const relative = value(env, "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
      const full = value(env, "AWS_CONTAINER_CREDENTIALS_FULL_URI");
      if (relative === undefined && full === undefined) {
        return new Unavailable(
          "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI and AWS_CONTAINER_CREDENTIALS_FULL_URI are not set",
        );
      }
      const url =
        relative !== undefined
          ? URL.parse(`http://169.254.170.2${relative.startsWith("/") ? "" : "/"}${relative}`)
          : URL.parse(full ?? "");
      if (
        url === null ||
        url.protocol !== "http:" ||
        !(LOOPBACK.test(url.hostname) || CONTAINER_HOSTS.test(url.hostname))
      ) {
        throw failure(
          name,
          "the container credentials endpoint",
          "AWS_CONTAINER_CREDENTIALS_FULL_URI must be an http:// URL on a loopback address, 169.254.170.2, 169.254.170.23 or fd00:ec2::23",
        );
      }
      const description = `the container credentials endpoint at ${url.host} (an ECS task role or EKS Pod Identity)`;
      return {
        source,
        endpoints: [url],
        direct: true,
        attempt: async (call) => {
          const tokenFile = value(env, "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE");
          const authorization =
            tokenFile !== undefined
              ? (
                  await readFile(tokenFile, "utf8").catch((error: Error) => {
                    throw failure(
                      name,
                      description,
                      `cannot read the authorization token file: ${error.message}`,
                    );
                  })
                ).trim()
              : value(env, "AWS_CONTAINER_AUTHORIZATION_TOKEN");
          const reply = await call({
            url,
            headers: authorization !== undefined ? { authorization } : {},
            timeoutMs: IMDS_TIMEOUT_MS * 2,
          }).catch((error: Error) => {
            throw failure(name, description, error.message, authorization ? [authorization] : []);
          });
          if (reply.status !== 200) {
            throw failure(name, description, `the endpoint answered ${reply.status}`);
          }
          return awsKeys(
            name,
            description,
            parseJson(reply.body),
            authorization ? [authorization] : [],
          );
        },
      };
    }
    case "instance": {
      if (value(env, "AWS_EC2_METADATA_DISABLED")?.toLowerCase() === "true") {
        return new Unavailable("AWS_EC2_METADATA_DISABLED is true");
      }
      const base = URL.parse(
        value(env, "AWS_EC2_METADATA_SERVICE_ENDPOINT") ?? "http://169.254.169.254",
      );
      if (base === null || base.protocol !== "http:") {
        throw failure(
          name,
          "the instance metadata service",
          "AWS_EC2_METADATA_SERVICE_ENDPOINT is not an http:// URL",
        );
      }
      return {
        source,
        endpoints: [base],
        direct: true,
        attempt: async (call) => {
          const at = (p: string) => new URL(p, base);
          const service = `the instance metadata service at ${base.host}`;
          let session: Reply;
          try {
            session = await call({
              url: at("/latest/api/token"),
              method: "PUT",
              headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
              timeoutMs: IMDS_TIMEOUT_MS,
            });
          } catch (error) {
            if (unreachable(error)) return new Unavailable(`no answer from ${service}`);
            throw failure(name, service, (error as Error).message);
          }
          if (session.status !== 200) {
            throw failure(
              name,
              service,
              `it refused a session token (${session.status}); Hatchmark reads instance credentials with IMDSv2 only`,
            );
          }
          const headers = { "x-aws-ec2-metadata-token": session.body.trim() };
          const roles = await call({
            url: at("/latest/meta-data/iam/security-credentials/"),
            headers,
            timeoutMs: IMDS_TIMEOUT_MS,
          }).catch((error: Error) => {
            throw failure(name, service, error.message);
          });
          const role = roles.status === 200 ? roles.body.split("\n")[0]?.trim() : undefined;
          if (role === undefined || role === "") {
            return new Unavailable(`${service} has no IAM role for this instance`);
          }
          const description = `the instance role ${role} from ${service}`;
          const keys = await call({
            url: at(`/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`),
            headers,
            timeoutMs: IMDS_TIMEOUT_MS,
          }).catch((error: Error) => {
            throw failure(name, description, error.message);
          });
          const json = parseJson(keys.body);
          if (keys.status !== 200 || (field(json, "Code") ?? "Success") !== "Success") {
            throw failure(
              name,
              description,
              `it answered ${keys.status} ${identifier(field(json, "Code")) ?? ""}`.trim(),
            );
          }
          return awsKeys(name, description, json);
        },
      };
    }
  }
}

const authorityHost = (env: Env) =>
  URL.parse(value(env, "AZURE_AUTHORITY_HOST") ?? "https://login.microsoftonline.com/");

function entraPlan(
  name: string,
  source: AzureSource,
  env: Env,
  description: string,
  form: () => Promise<{ body: Record<string, string>; secrets: string[] }>,
): Plan {
  const tenant = value(env, "AZURE_TENANT_ID") ?? "";
  const host = authorityHost(env);
  if (host === null || (host.protocol !== "https:" && host.protocol !== "http:")) {
    throw failure(name, description, "AZURE_AUTHORITY_HOST is not an http(s) URL");
  }
  const url = new URL(
    `${host.pathname.replace(/\/?$/, "/")}${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    host,
  );
  return {
    source,
    endpoints: [url],
    attempt: async (call) => {
      const { body, secrets } = await form();
      const reply = await call({
        url,
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          scope: `${STORAGE_SCOPE}.default`,
          ...body,
        }).toString(),
      }).catch((error: Error) => {
        throw failure(name, description, `${url.host}: ${error.message}`, secrets);
      });
      return azureToken(name, description, reply, secrets);
    },
  };
}

function azureExpiry(
  json: Record<string, unknown> | undefined,
  receivedAt: number,
): Date | undefined {
  const on = Number(field(json, "expires_on"));
  const within = Number(field(json, "expires_in"));
  if (Number.isFinite(on) && on > 0) return new Date(on * 1000);
  if (Number.isFinite(within) && within > 0) return new Date(receivedAt + within * 1000);
  return undefined;
}

function azureToken(
  name: string,
  description: string,
  reply: Reply,
  extra: string[],
  receivedAt = Date.now(),
): AmbientCredentials {
  const json = parseJson(reply.body);
  const token = field(json, "access_token");
  if (reply.status !== 200 || token === undefined) {
    const reason = [
      identifier(field(json, "error")),
      /\bAADSTS\d{4,8}\b/.exec(field(json, "error_description") ?? "")?.[0],
    ].filter((part) => part !== undefined);
    throw failure(
      name,
      description,
      `the token request failed with ${reply.status}${reason.length > 0 ? ` (${reason.join(", ")})` : ""}`,
      extra,
    );
  }
  const expires = azureExpiry(json, receivedAt);
  return {
    cloud: "azure",
    description,
    token,
    ...(expires !== undefined ? { expires } : {}),
    secrets: [token, ...extra],
  };
}

function azurePlan(name: string, source: AzureSource, env: Env): Plan | Unavailable {
  const client = value(env, "AZURE_CLIENT_ID");
  const tenant = value(env, "AZURE_TENANT_ID");
  switch (source) {
    case "env": {
      const secret = value(env, "AZURE_CLIENT_SECRET");
      if (client === undefined || tenant === undefined || secret === undefined) {
        return new Unavailable(
          "AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET are not all set",
        );
      }
      return entraPlan(
        name,
        source,
        env,
        `the service principal ${client} in tenant ${tenant} from AZURE_CLIENT_SECRET`,
        async () => ({ body: { client_id: client, client_secret: secret }, secrets: [secret] }),
      );
    }
    case "workload_identity": {
      const file = value(env, "AZURE_FEDERATED_TOKEN_FILE");
      if (client === undefined || tenant === undefined || file === undefined) {
        return new Unavailable(
          "AZURE_FEDERATED_TOKEN_FILE, AZURE_CLIENT_ID and AZURE_TENANT_ID are not all set",
        );
      }
      const description = `the workload identity ${client} in tenant ${tenant} with the token in ${file}`;
      return entraPlan(name, source, env, description, async () => {
        const assertion = (
          await readFile(file, "utf8").catch((error: Error) => {
            throw failure(name, description, `cannot read the token file: ${error.message}`);
          })
        ).trim();
        return {
          body: {
            client_id: client,
            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: assertion,
          },
          secrets: [assertion],
        };
      });
    }
    case "managed_identity": {
      const endpoint = value(env, "IDENTITY_ENDPOINT");
      const header = value(env, "IDENTITY_HEADER");
      const which = client !== undefined ? ` ${client}` : "";
      if (endpoint !== undefined && header !== undefined) {
        const url = URL.parse(endpoint);
        if (
          url === null ||
          url.protocol !== "http:" ||
          !(LOOPBACK.test(url.hostname) || /^169\.254\.\d+\.\d+$/.test(url.hostname))
        ) {
          throw failure(
            name,
            "the managed identity endpoint",
            "IDENTITY_ENDPOINT must be an http:// URL on a loopback or link-local address",
          );
        }
        url.searchParams.set("resource", STORAGE_SCOPE);
        url.searchParams.set("api-version", "2019-08-01");
        if (client !== undefined) url.searchParams.set("client_id", client);
        const description = `the managed identity${which} from IDENTITY_ENDPOINT at ${url.host}`;
        return {
          source,
          endpoints: [url],
          direct: true,
          attempt: async (call) => {
            const reply = await call({ url, headers: { "x-identity-header": header } }).catch(
              (error: Error) => {
                throw failure(name, description, error.message, [header]);
              },
            );
            return azureToken(name, description, reply, [header]);
          },
        };
      }
      const base = URL.parse(
        value(env, "AZURE_POD_IDENTITY_AUTHORITY_HOST") ?? "http://169.254.169.254",
      );
      if (base === null || base.protocol !== "http:") {
        throw failure(
          name,
          "the instance metadata service",
          "AZURE_POD_IDENTITY_AUTHORITY_HOST is not an http:// URL",
        );
      }
      const url = new URL("/metadata/identity/oauth2/token", base);
      url.searchParams.set("api-version", "2018-02-01");
      url.searchParams.set("resource", STORAGE_SCOPE);
      if (client !== undefined) url.searchParams.set("client_id", client);
      const service = `the instance metadata service at ${base.host}`;
      const description = `the managed identity${which} from ${service}`;
      return {
        source,
        endpoints: [url],
        direct: true,
        attempt: async (call) => {
          let answer: ImdsAnswer;
          try {
            answer = await sharedImdsAnswer(env, url.href, () => imdsToken(call, url, service));
          } catch (error) {
            throw failure(name, description, (error as Error).message);
          }
          if (answer instanceof Unavailable) return answer;
          const { reply, receivedAt } = answer;
          if (reply.status === 400 && /identity not found/i.test(reply.body)) {
            return new Unavailable(`${service} has no managed identity${which} for this machine`);
          }
          return azureToken(name, description, reply, [], receivedAt);
        },
      };
    }
  }
}

type ImdsAnswer = Unavailable | { reply: Reply; receivedAt: number };

const imdsAnswers = new WeakMap<
  Env,
  Map<string, { answer: Promise<ImdsAnswer>; until?: number }>
>();

/**
 * Asks Azure's instance metadata service for a token. A request without the Metadata header is
 * answered at once and only shows the service is there; the token request after it can wait while
 * the service fetches a token from Entra ID, so it gets a longer timeout and one retry.
 */
async function imdsToken(
  call: (request: Call) => Promise<Reply>,
  url: URL,
  service: string,
): Promise<ImdsAnswer> {
  try {
    await call({ url, timeoutMs: IMDS_TIMEOUT_MS });
  } catch (error) {
    if (unreachable(error)) return new Unavailable(`no answer from ${service}`);
    throw error;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const reply = await call({
        url,
        headers: { metadata: "true" },
        timeoutMs: IMDS_TOKEN_TIMEOUT_MS,
      });
      if (attempt === 2 || (reply.status !== 429 && reply.status < 500)) {
        return { reply, receivedAt: Date.now() };
      }
    } catch (error) {
      if (attempt === 2 || !unreachable(error)) throw error;
    }
  }
}

function sharedImdsAnswer(
  env: Env,
  key: string,
  ask: () => Promise<ImdsAnswer>,
): Promise<ImdsAnswer> {
  let answers = imdsAnswers.get(env);
  if (answers === undefined) {
    answers = new Map();
    imdsAnswers.set(env, answers);
  }
  const known = answers.get(key);
  if (known !== undefined && (known.until === undefined || Date.now() < known.until)) {
    return known.answer;
  }
  const answer = ask();
  const entry: { answer: Promise<ImdsAnswer>; until?: number } = { answer };
  answers.set(key, entry);
  const run = answers;
  const forget = () => {
    if (run.get(key) === entry) run.delete(key);
  };
  answer.then((outcome) => {
    if (outcome instanceof Unavailable || outcome.reply.status !== 200) return forget();
    const json = parseJson(outcome.reply.body);
    if (field(json, "access_token") === undefined) return forget();
    const expires = azureExpiry(json, outcome.receivedAt);
    if (expires === undefined) return forget();
    const until = Math.min(
      outcome.receivedAt + IMDS_SHARE_MS,
      expires.getTime() - IMDS_EXPIRY_MARGIN_MS,
    );
    if (until <= Date.now()) return forget();
    entry.until = until;
  }, forget);
  return answer;
}

/** Throws HM2054 when HATCHMARK_NO_AMBIENT_CREDENTIALS forbids ambient credentials on this machine. */
export function assertAmbientAllowed(name: string, network: NetworkSettings): void {
  if (!network.ambientForbidden) return;
  throw new DatabaseError(
    "HM2054",
    `source "${name}" asks for ambient credentials, and HATCHMARK_NO_AMBIENT_CREDENTIALS forbids them on this machine`,
    "name the credential variables in storage instead, or unset HATCHMARK_NO_AMBIENT_CREDENTIALS where the project is trusted",
  );
}

/**
 * Credentials for a source with storage.credentials: ambient, from the first source of the chain
 * that this machine offers. A source whose settings are present but that fails stops the chain, so
 * a broken role never falls back to another identity. Requests go through an egress guard that
 * reaches only the chain's endpoints, and through HTTPS_PROXY or HTTP_PROXY when one is set.
 */
export async function ambientCredentials(options: {
  name: string;
  cloud: "aws" | "azure";
  chain: readonly string[];
  region: string;
  env: Env;
  network: NetworkSettings;
}): Promise<AmbientCredentials> {
  const { name, cloud, chain, env, network } = options;
  assertAmbientAllowed(name, network);
  const ca = await caBundle(network);
  const skipped: string[] = [];
  for (const source of chain) {
    const plan =
      cloud === "aws"
        ? awsPlan(name, source as AwsSource, env, options.region)
        : azurePlan(name, source as AzureSource, env);
    if (plan instanceof Unavailable) {
      skipped.push(`${source}: ${plan.reason}`);
      continue;
    }
    for (const endpoint of plan.direct === true ? [] : plan.endpoints) {
      const tls = endpoint.protocol === "https:";
      const proxy = network.proxies[tls ? "https" : "http"];
      const port = Number(endpoint.port || (tls ? 443 : 80));
      if (proxy !== undefined && "problem" in proxy && !proxy.bypass(endpoint.hostname, port)) {
        throw proxyProblem(proxy);
      }
    }
    const guard = await startEgressGuard(
      plan.endpoints.map(authority),
      plan.direct === true ? {} : network.proxies,
    );
    try {
      const outcome = await plan.attempt(sendThrough(guard, ca));
      if (!(outcome instanceof Unavailable)) return outcome;
      skipped.push(`${source}: ${outcome.reason}`);
    } finally {
      await guard.close();
    }
  }
  throw new DatabaseError(
    "HM2053",
    `no ambient ${cloud === "aws" ? "AWS" : "Azure"} credentials for source "${name}" on this machine (${skipped.join("; ")})`,
    `run on a machine with an identity that storage.chain names (${chain.join(", ")}), or add a source to storage.chain`,
  );
}

/** The ambient credentials of a cloud storage source with storage.credentials: ambient. */
export function sourceCredentials(
  name: string,
  source: RemoteSource,
  env: Env,
  network: NetworkSettings,
): Promise<AmbientCredentials> {
  const azure = /^(azure|az):/.test(source.path);
  return ambientCredentials({
    name,
    cloud: azure ? "azure" : "aws",
    chain: source.storage.chain ?? (azure ? DEFAULT_AZURE_CHAIN : DEFAULT_AWS_CHAIN),
    region:
      value(env, "AWS_REGION") ??
      value(env, "AWS_DEFAULT_REGION") ??
      source.storage.region ??
      "us-east-1",
    env,
    network,
  });
}
