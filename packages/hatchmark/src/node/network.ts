import { readFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import type { DuckDBConnection } from "@duckdb/node-api";
import { DatabaseError } from "./database.js";

/** A proxy that outbound requests go through, as set in HTTPS_PROXY or HTTP_PROXY. */
export interface Upstream {
  host: string;
  port: number;
  /** The proxy URL without its user and password, for messages. */
  label: string;
  /** The variable it was read from, such as HTTPS_PROXY. */
  variable: string;
  username: string;
  password: string;
  /** The Proxy-Authorization header for the proxy's user and password, if it has any. */
  authorization?: string;
  /** Whether a destination is reached directly instead: NO_PROXY, and link-local hosts. */
  bypass(host: string, port: number): boolean;
}

/** A proxy variable whose value Hatchmark cannot use: only a request that needs it fails. */
export interface UnusableProxy {
  variable: string;
  /** Why it cannot be used, without the value itself. */
  problem: string;
  help: string;
  bypass(host: string, port: number): boolean;
}

/** The proxies for https:// destinations (and CONNECT tunnels) and for plain http:// ones. */
export interface Proxies {
  https?: Upstream | UnusableProxy;
  http?: Upstream | UnusableProxy;
}

/** The HM2056 error for a request that needs a proxy variable Hatchmark cannot use. */
export const proxyProblem = (proxy: UnusableProxy) =>
  new DatabaseError("HM2056", proxy.problem, proxy.help);

/** How this machine reaches the network, set by whoever runs Hatchmark rather than by a project. */
export interface NetworkSettings {
  proxies: Proxies;
  /** HATCHMARK_CA_FILE: a PEM bundle that replaces the system's trusted roots. */
  caFile?: string;
  /** HATCHMARK_NO_AMBIENT_CREDENTIALS is set: no source may use credentials it finds on the machine. */
  ambientForbidden: boolean;
  /** Values that must never appear in a message. */
  secrets: string[];
}

const setting = (env: Readonly<Record<string, string | undefined>>, name: string) => {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

/** A NO_PROXY entry that matches no host, set while libcurl must not bypass the egress guard. */
export const HELD_PROXY_EXCLUSION = "hatchmark-held.invalid";

const heldProxyExclusions: Record<string, string | undefined> = {};

/** Records the operator's no_proxy and NO_PROXY, which networkSettings reads in place of the hold. */
export function holdProxyExclusions(values: Record<string, string | undefined>): void {
  Object.assign(heldProxyExclusions, values);
}

const proxyExclusions = (env: Readonly<Record<string, string | undefined>>, name: string) => {
  const value = setting(env, name);
  return value === HELD_PROXY_EXCLUSION ? setting(heldProxyExclusions, name) : value;
};

/** A copy of env with the operator's no_proxy and NO_PROXY in place of a hold's. */
export function operatorEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const copy = { ...env };
  for (const name of ["NO_PROXY", "no_proxy"]) {
    if (copy[name] !== HELD_PROXY_EXCLUSION) continue;
    const held = heldProxyExclusions[name];
    if (held === undefined) delete copy[name];
    else copy[name] = held;
  }
  return copy;
}

const bareHost = (host: string) => host.replace(/^\[|\]$/g, "").toLowerCase();

/** Whether host is a link-local address, where cloud metadata services such as 169.254.169.254 answer. */
export const isLinkLocal = (host: string) => linkLocal(bareHost(host));

const linkLocal = (host: string) =>
  /^169\.254\.\d+\.\d+$/.test(host) ||
  /^fe[89ab][0-9a-f]?:/i.test(host) ||
  /^fd00:ec2:/i.test(host) ||
  /^::ffff:169\.254\.\d+\.\d+$/i.test(host);

function noProxyRule(entry: string): (host: string, port: number) => boolean {
  if (entry === "*") return () => true;
  const cidr = /^(?:\[([0-9a-f:.]+)\]|([0-9a-f:.]+))\/(\d{1,3})(?::(\d+))?$/i.exec(entry);
  if (cidr !== null) {
    const [, bracketed, plain, bits = "", port] = cidr;
    const address = bracketed ?? plain ?? "";
    const family = isIP(address);
    const prefix = Number(bits);
    if (
      family === 0 ||
      (bracketed !== undefined && family !== 6) ||
      prefix > (family === 4 ? 32 : 128)
    )
      return () => false;
    const type = family === 4 ? "ipv4" : "ipv6";
    const range = new BlockList();
    range.addSubnet(address, prefix, type);
    return (host, destinationPort) =>
      (port === undefined || Number(port) === destinationPort) &&
      isIP(host) === family &&
      range.check(host, type);
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  const colon = entry.lastIndexOf(":");
  const [name, port] = bracketed
    ? [bracketed[1] ?? "", bracketed[2]]
    : colon > 0 && isIP(entry) !== 6 && /^\d+$/.test(entry.slice(colon + 1))
      ? [entry.slice(0, colon), entry.slice(colon + 1)]
      : [entry, undefined];
  const domain = bareHost(name).replace(/^\*?\./, "");
  return (host, destinationPort) =>
    (port === undefined || Number(port) === destinationPort) &&
    (host === domain || (isIP(host) === 0 && host.endsWith(`.${domain}`)));
}

function upstreamOf(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
  bypass: Upstream["bypass"],
): { upstream?: Upstream | UnusableProxy; secrets: string[] } {
  const variable = names.find((name) => setting(env, name) !== undefined);
  const raw = variable === undefined ? undefined : setting(env, variable);
  if (variable === undefined || raw === undefined) return { secrets: [] };
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  const decoded = (text: string) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return undefined;
    }
  };
  const password = decoded(url?.password ?? "");
  const username = decoded(url?.username ?? "");
  const secrets = [url?.password ?? "", password ?? ""].filter((s) => s !== "");
  const unusable = (problem: string) => ({
    secrets,
    upstream: {
      variable,
      problem,
      help: `set it to the proxy's address, such as ${variable}=http://proxy.example.com:3128; a user and password go in the URL, percent-encoded, such as http://user:p%40ss@proxy.example.com:3128`,
      bypass,
    },
  });
  if (url === null || url.protocol !== "http:" || url.hostname === "" || url.pathname.length > 1) {
    return unusable(`${variable} is not an http:// proxy URL`);
  }
  if (password === undefined || username === undefined) {
    return unusable(`${variable} has a user or password that is not valid percent-encoding`);
  }
  return {
    secrets,
    upstream: {
      host: bareHost(url.hostname),
      port: Number(url.port || 80),
      label: `http://${url.host}`,
      variable,
      username,
      password,
      ...(username !== "" || password !== ""
        ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` }
        : {}),
      bypass,
    },
  };
}

/**
 * The operator's network settings, with the proxy variables read as curl reads them: https_proxy or
 * HTTPS_PROXY for https:// destinations, http_proxy only for http:// ones, no_proxy or NO_PROXY,
 * then HATCHMARK_CA_FILE and HATCHMARK_NO_AMBIENT_CREDENTIALS. ALL_PROXY is not read. A proxy value
 * Hatchmark cannot use is kept as an UnusableProxy rather than thrown, so only requests that need
 * it fail.
 */
export function networkSettings(
  env: Readonly<Record<string, string | undefined>>,
): NetworkSettings {
  const ambientForbidden = setting(env, "HATCHMARK_NO_AMBIENT_CREDENTIALS") !== undefined;
  const caFile = setting(env, "HATCHMARK_CA_FILE");
  const rules = (proxyExclusions(env, "no_proxy") ?? proxyExclusions(env, "NO_PROXY") ?? "")
    .split(/[\s,]+/)
    .filter((entry) => entry !== "")
    .map(noProxyRule);
  const bypass = (host: string, destinationPort: number) => {
    const bare = bareHost(host);
    return linkLocal(bare) || rules.some((rule) => rule(bare, destinationPort));
  };
  const https = upstreamOf(env, ["https_proxy", "HTTPS_PROXY"], bypass);
  const http = upstreamOf(env, ["http_proxy"], bypass);
  return {
    ambientForbidden,
    ...(caFile !== undefined ? { caFile } : {}),
    secrets: [...new Set([...https.secrets, ...http.secrets])],
    proxies: {
      ...(https.upstream !== undefined ? { https: https.upstream } : {}),
      ...(http.upstream !== undefined ? { http: http.upstream } : {}),
    },
  };
}

/** The PEM bundle of HATCHMARK_CA_FILE, or undefined when it is not set. */
export async function caBundle(network: NetworkSettings): Promise<string | undefined> {
  if (network.caFile === undefined) return undefined;
  try {
    return await readFile(network.caFile, "utf8");
  } catch (error) {
    throw new DatabaseError(
      "HM2056",
      `cannot read the certificate bundle ${network.caFile} that HATCHMARK_CA_FILE names: ${(error as Error).message}`,
      "set HATCHMARK_CA_FILE to a readable PEM file with the certificate authorities to trust",
    );
  }
}

const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * Installs and loads a DuckDB extension, through the http:// proxy when one is set. DuckDB downloads
 * extensions over plain HTTP and checks their signatures, so the certificate bundle plays no part.
 */
export async function installExtension(
  connection: DuckDBConnection,
  extension: string,
  network: NetworkSettings,
  community = false,
): Promise<void> {
  const host = community ? "community-extensions.duckdb.org" : "extensions.duckdb.org";
  const proxy =
    network.proxies.http !== undefined && !network.proxies.http.bypass(host, 80)
      ? network.proxies.http
      : undefined;
  if (proxy !== undefined && "problem" in proxy) {
    try {
      await connection.run(`LOAD ${extension}`);
      return;
    } catch {
      throw proxyProblem(proxy);
    }
  }
  if (proxy !== undefined) {
    await connection.run(`SET http_proxy = ${sqlText(`${proxy.host}:${proxy.port}`)}`);
    await connection.run(`SET http_proxy_username = ${sqlText(proxy.username)}`);
    await connection.run(`SET http_proxy_password = ${sqlText(proxy.password)}`);
  }
  try {
    await connection.run(`INSTALL ${extension}${community ? " FROM community" : ""}`);
    await connection.run(`LOAD ${extension}`);
  } finally {
    if (proxy !== undefined) {
      await connection.run("RESET http_proxy");
      await connection.run("RESET http_proxy_username");
      await connection.run("RESET http_proxy_password");
    }
  }
}
