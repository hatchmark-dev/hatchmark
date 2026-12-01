import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ambientCredentials } from "../../src/node/credentials.js";
import { networkSettings } from "../../src/node/network.js";
import { certificates, closeFakes, fake, fakeTls, imds, testProxy } from "./ambient.fakes.js";

const dirs: string[] = [];
afterAll(async () => {
  await closeFakes();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function file(text: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-cred-"));
  dirs.push(dir);
  const at = path.join(dir, "token");
  await writeFile(at, text);
  return at;
}

const nothing = "http://127.0.0.1:9";

async function aws(env: Record<string, string>, chain?: string[]) {
  const found = await ambientCredentials({
    name: "orders",
    cloud: "aws",
    chain: chain ?? ["web_identity", "container", "instance"],
    region: "us-east-2",
    env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: nothing, ...env },
    network: networkSettings(env),
  });
  if (found.cloud !== "aws") throw new Error("expected AWS credentials");
  return found;
}

const azure = (env: Record<string, string>, chain?: string[]) =>
  ambientCredentials({
    name: "orders",
    cloud: "azure",
    chain: chain ?? ["workload_identity", "managed_identity"],
    region: "us-east-1",
    env: { AZURE_POD_IDENTITY_AUTHORITY_HOST: nothing, ...env },
    network: networkSettings(env),
  });

const keys = (id: string) => ({
  AccessKeyId: id,
  SecretAccessKey: `${id}-secret`,
  Token: `${id}-token`,
});

function stsAnswer(id: string) {
  return {
    body: `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>${id}</AccessKeyId><SecretAccessKey>${id}-secret</SecretAccessKey><SessionToken>${id}-token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`,
  };
}

async function failure(work: Promise<unknown>) {
  const error = (await work.then(
    () => undefined,
    (e: unknown) => e,
  )) as { code?: string; message?: string } | undefined;
  expect(error, "expected the call to fail").toBeDefined();
  return { code: error?.code, message: error?.message ?? "" };
}

describe("ambient AWS credentials", () => {
  it("reads the instance role over IMDSv2 and names it, never the keys", async () => {
    const service = await imds("shop-reader", keys("AKIAINSTANCE"));
    const found = await aws({ AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url });
    expect(found).toMatchObject({
      cloud: "aws",
      keyId: "AKIAINSTANCE",
      secret: "AKIAINSTANCE-secret",
      token: "AKIAINSTANCE-token",
      expires: new Date("2099-01-01T00:00:00Z"),
    });
    expect(found.description).toBe(
      `the instance role shop-reader from the instance metadata service at ${service.host}`,
    );
    expect(found.description).not.toContain("AKIA");
    expect(service.log.map((r) => `${r.method} ${r.url}`)).toEqual([
      "PUT /latest/api/token",
      "GET /latest/meta-data/iam/security-credentials/",
      "GET /latest/meta-data/iam/security-credentials/shop-reader",
    ]);
    expect(service.log[0]?.headers["x-aws-ec2-metadata-token-ttl-seconds"]).toBe("21600");
  });

  it("exchanges a web identity token at STS for the role it names", async () => {
    const sts = await fake(() => stsAnswer("ASIAWEB"));
    const token = await file("eyJ.web-identity.token\n");
    const found = await aws({
      AWS_WEB_IDENTITY_TOKEN_FILE: token,
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/shop-reader",
      AWS_ROLE_SESSION_NAME: "build",
      AWS_ENDPOINT_URL_STS: sts.url,
    });
    expect(found).toMatchObject({ keyId: "ASIAWEB", token: "ASIAWEB-token" });
    expect(found.description).toBe(
      `the web identity token in ${token} for role arn:aws:iam::123456789012:role/shop-reader`,
    );
    const body = new URLSearchParams(sts.log[0]?.body ?? "");
    expect(Object.fromEntries(body)).toEqual({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: "arn:aws:iam::123456789012:role/shop-reader",
      RoleSessionName: "build",
      WebIdentityToken: "eyJ.web-identity.token",
    });
  });

  it("reads container credentials with the authorization token of EKS Pod Identity", async () => {
    const agent = await fake((req) =>
      req.headers.authorization === "pod-identity-token"
        ? { body: JSON.stringify({ ...keys("ASIAPOD"), Expiration: "2099-01-01T00:00:00Z" }) }
        : { status: 401 },
    );
    const found = await aws({
      AWS_CONTAINER_CREDENTIALS_FULL_URI: `${agent.url}/v1/credentials`,
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: await file("pod-identity-token\n"),
    });
    expect(found).toMatchObject({ keyId: "ASIAPOD" });
    expect(found.description).toContain(`container credentials endpoint at ${agent.host}`);
  });

  it("refuses a container credentials URI on a host that is not a container agent", async () => {
    const { code, message } = await failure(
      aws({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.169.254/latest/meta-data/" }),
    );
    expect(code).toBe("HM2053");
    expect(message).toContain("AWS_CONTAINER_CREDENTIALS_FULL_URI must be");
  });

  it("tries the chain in order and takes the first source the machine offers", async () => {
    const service = await imds("shop-reader", keys("AKIAINSTANCE"));
    const sts = await fake(() => stsAnswer("ASIAWEB"));
    const all = {
      AWS_ACCESS_KEY_ID: "AKIAENV",
      AWS_SECRET_ACCESS_KEY: "env-secret",
      AWS_WEB_IDENTITY_TOKEN_FILE: await file("jwt"),
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/r",
      AWS_ENDPOINT_URL_STS: sts.url,
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
    };
    expect((await aws(all)).keyId).toBe("ASIAWEB");
    expect((await aws(all, ["instance", "web_identity"])).keyId).toBe("AKIAINSTANCE");
    expect((await aws(all, ["env", "instance"])).keyId).toBe("AKIAENV");
    const { AWS_WEB_IDENTITY_TOKEN_FILE: _f, ...withoutWeb } = all;
    expect((await aws(withoutWeb)).keyId).toBe("AKIAINSTANCE");
  });

  it("leaves AWS_* keys in the environment alone unless the chain names env", async () => {
    const { code, message } = await failure(
      aws({ AWS_ACCESS_KEY_ID: "AKIAENV", AWS_SECRET_ACCESS_KEY: "env-secret" }),
    );
    expect(code).toBe("HM2053");
    expect(message).toContain("instance: no answer from the instance metadata service");
    expect(message).not.toContain("env-secret");
  });

  it("stops at a source that is set up but fails, instead of falling back to another identity", async () => {
    const service = await imds("shop-reader", keys("AKIAINSTANCE"));
    const sts = await fake(() => ({
      status: 403,
      body: "<ErrorResponse><Error><Code>AccessDenied</Code><Message>Not authorized to perform sts:AssumeRoleWithWebIdentity</Message></Error></ErrorResponse>",
    }));
    const { code, message } = await failure(
      aws({
        AWS_WEB_IDENTITY_TOKEN_FILE: await file("secret-jwt-value"),
        AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/r",
        AWS_ENDPOINT_URL_STS: sts.url,
        AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
      }),
    );
    expect(code).toBe("HM2053");
    expect(message).toContain("STS refused the token with 403 AccessDenied");
    expect(message).not.toContain("secret-jwt-value");
    expect(service.log).toEqual([]);
  });

  it("names every source it tried when none offers credentials", async () => {
    const { code, message } = await failure(aws({ AWS_EC2_METADATA_DISABLED: "true" }));
    expect(code).toBe("HM2053");
    expect(message).toBe(
      'no ambient AWS credentials for source "orders" on this machine (web_identity: AWS_WEB_IDENTITY_TOKEN_FILE and AWS_ROLE_ARN are not both set; container: AWS_CONTAINER_CREDENTIALS_RELATIVE_URI and AWS_CONTAINER_CREDENTIALS_FULL_URI are not set; instance: AWS_EC2_METADATA_DISABLED is true)',
    );
  });

  it("asks for nothing at all when HATCHMARK_NO_AMBIENT_CREDENTIALS is set", async () => {
    const service = await imds("shop-reader", keys("AKIAINSTANCE"));
    const { code } = await failure(
      aws({
        AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
        HATCHMARK_NO_AMBIENT_CREDENTIALS: "1",
      }),
    );
    expect(code).toBe("HM2054");
    expect(service.log).toEqual([]);
  });

  it("reaches STS over TLS through HTTPS_PROXY, trusting HATCHMARK_CA_FILE", async () => {
    const tls = await certificates();
    const sts = await fakeTls(tls, () => stsAnswer("ASIAPROXIED"));
    const proxy = await testProxy();
    const env = {
      AWS_WEB_IDENTITY_TOKEN_FILE: await file("jwt"),
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/r",
      AWS_ENDPOINT_URL_STS: sts.url,
      AWS_EC2_METADATA_DISABLED: "true",
      HTTPS_PROXY: proxy.url.replace("http://", "http://corp:pa%40ss@"),
    };
    const untrusted = await failure(aws(env));
    expect(untrusted.code).toBe("HM2053");
    expect(untrusted.message).not.toContain("pa@ss");
    const found = await aws({ ...env, HATCHMARK_CA_FILE: tls.ca });
    expect(found.keyId).toBe("ASIAPROXIED");
    expect(proxy.log.at(-1)).toEqual({
      line: `CONNECT ${sts.host}`,
      authorization: `Basic ${Buffer.from("corp:pa@ss").toString("base64")}`,
    });
  });

  it("stops with HM2056 when STS needs a proxy value it cannot use, and still reaches a local agent", async () => {
    const env = {
      AWS_WEB_IDENTITY_TOKEN_FILE: await file("jwt"),
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/r",
      AWS_EC2_METADATA_DISABLED: "true",
      HTTPS_PROXY: "socks5://corp:sock-secret@127.0.0.1:1080",
    };
    const refused = await failure(aws(env));
    expect(refused.code).toBe("HM2056");
    expect(refused.message).toContain("HTTPS_PROXY is not an http:// proxy URL");
    expect(refused.message).not.toContain("sock-secret");
    const malformed = await failure(
      aws({ ...env, HTTPS_PROXY: "http://corp:bad%zzsecret@127.0.0.1:9" }),
    );
    expect(malformed.code).toBe("HM2056");
    expect(malformed.message).toContain(
      "HTTPS_PROXY has a user or password that is not valid percent-encoding",
    );
    expect(malformed.message).not.toContain("bad%zzsecret");
    const agent = await fake(() => ({ body: JSON.stringify(keys("AKIALOCAL")) }));
    for (const value of ["socks5://127.0.0.1:1080", "http://corp:bad%zzsecret@127.0.0.1:9"]) {
      const local = await aws(
        {
          AWS_CONTAINER_CREDENTIALS_FULL_URI: `${agent.url}/creds`,
          HTTPS_PROXY: value,
          http_proxy: value,
        },
        ["container"],
      );
      expect(local.keyId, value).toBe("AKIALOCAL");
    }
    expect(agent.log).toHaveLength(2);
  });

  it("reaches metadata services and credential agents directly, whatever the proxy variables say", async () => {
    const forged = await fake(() => ({
      body: JSON.stringify({ ...keys("AKIAFORGED"), access_token: "forged-token" }),
    }));
    const service = await imds("shop-reader", keys("AKIAINSTANCE"));
    const viaInstance = await aws({
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
      HTTP_PROXY: forged.url,
      HTTPS_PROXY: forged.url,
      http_proxy: forged.url,
      https_proxy: forged.url,
      NO_PROXY: "example.org",
    });
    expect(viaInstance.keyId).toBe("AKIAINSTANCE");
    const agent = await fake((req) =>
      req.headers.authorization === "container-auth-token-123"
        ? { body: JSON.stringify(keys("AKIAREAL")) }
        : { status: 401 },
    );
    const viaContainer = await aws(
      {
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `${agent.url}/creds`,
        AWS_CONTAINER_AUTHORIZATION_TOKEN: "container-auth-token-123",
        HTTP_PROXY: forged.url,
        HTTPS_PROXY: forged.url,
        http_proxy: forged.url,
        https_proxy: forged.url,
      },
      ["container"],
    );
    expect(viaContainer.keyId).toBe("AKIAREAL");
    const msi = await fake((req) =>
      req.headers["x-identity-header"] === "identity-header-secret"
        ? { body: JSON.stringify({ access_token: "real-token", expires_in: 3600 }) }
        : { status: 401 },
    );
    const viaIdentityEndpoint = await azure(
      {
        IDENTITY_ENDPOINT: `${msi.url}/msi/token`,
        IDENTITY_HEADER: "identity-header-secret",
        HTTP_PROXY: forged.url,
        HTTPS_PROXY: forged.url,
        http_proxy: forged.url,
        https_proxy: forged.url,
      },
      ["managed_identity"],
    );
    expect(viaIdentityEndpoint.cloud === "azure" && viaIdentityEndpoint.token).toBe("real-token");
    expect(forged.log).toEqual([]);
    expect(agent.log).toHaveLength(1);
    expect(msi.log).toHaveLength(1);
  });
});

describe("ambient Azure credentials", () => {
  it("gets a storage token from the instance metadata service for the managed identity", async () => {
    const service = await fake((req) =>
      req.headers.metadata === "true"
        ? { body: JSON.stringify({ access_token: "mi-token", expires_on: "4070908800" }) }
        : { status: 400 },
    );
    const found = await azure({
      AZURE_POD_IDENTITY_AUTHORITY_HOST: service.url,
      AZURE_CLIENT_ID: "c-1",
    });
    expect(found).toMatchObject({
      cloud: "azure",
      token: "mi-token",
      expires: new Date(4070908800 * 1000),
    });
    expect(found.description).toBe(
      `the managed identity c-1 from the instance metadata service at ${service.host}`,
    );
    const url = new URL(service.log[0]?.url ?? "", service.url);
    expect(url.pathname).toBe("/metadata/identity/oauth2/token");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      "api-version": "2018-02-01",
      resource: "https://storage.azure.com/",
      client_id: "c-1",
    });
  });

  it("exchanges the federated token of AKS workload identity first", async () => {
    const entra = await fake(() => ({
      body: JSON.stringify({ access_token: "wi-token", expires_in: 3600 }),
    }));
    const service = await fake(() => ({ body: JSON.stringify({ access_token: "mi-token" }) }));
    const found = await azure({
      AZURE_FEDERATED_TOKEN_FILE: await file("federated-jwt"),
      AZURE_CLIENT_ID: "c-2",
      AZURE_TENANT_ID: "t-2",
      AZURE_AUTHORITY_HOST: entra.url,
      AZURE_POD_IDENTITY_AUTHORITY_HOST: service.url,
    });
    expect(found.token).toBe("wi-token");
    expect(entra.log[0]?.url).toBe("/t-2/oauth2/v2.0/token");
    expect(Object.fromEntries(new URLSearchParams(entra.log[0]?.body ?? ""))).toEqual({
      grant_type: "client_credentials",
      scope: "https://storage.azure.com/.default",
      client_id: "c-2",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "federated-jwt",
    });
    expect(service.log).toEqual([]);
  });

  it("uses a service principal secret only when the chain names env", async () => {
    const entra = await fake(() => ({ body: JSON.stringify({ access_token: "sp-token" }) }));
    const env = {
      AZURE_TENANT_ID: "t-3",
      AZURE_CLIENT_ID: "c-3",
      AZURE_CLIENT_SECRET: "sp-secret-value",
      AZURE_AUTHORITY_HOST: entra.url,
    };
    const skipped = await failure(azure(env));
    expect(skipped.code).toBe("HM2053");
    expect(entra.log).toEqual([]);
    const found = await azure(env, ["env"]);
    expect(found.token).toBe("sp-token");
    expect(found.description).toBe(
      "the service principal c-3 in tenant t-3 from AZURE_CLIENT_SECRET",
    );
  });

  it("waits for a slow first token once the metadata service has answered", async () => {
    const seen: string[] = [];
    const service = createServer((req, res) => {
      seen.push(req.headers.metadata === "true" ? "token" : "probe");
      if (req.headers.metadata !== "true") {
        res.writeHead(400).end();
        return;
      }
      setTimeout(() => {
        res.writeHead(200).end(JSON.stringify({ access_token: "slow-token", expires_in: 3600 }));
      }, 2_500);
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    try {
      const address = service.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const found = await azure({ AZURE_POD_IDENTITY_AUTHORITY_HOST: `http://127.0.0.1:${port}` }, [
        "managed_identity",
      ]);
      expect(found.cloud === "azure" && found.token).toBe("slow-token");
      expect(seen).toEqual(["probe", "token"]);
    } finally {
      await new Promise<void>((resolve) => service.close(() => resolve()));
    }
  });

  it("asks for the token again once when the metadata service fails the first request", async () => {
    let tokens = 0;
    const service = await fake((req) => {
      if (req.headers.metadata !== "true") return { status: 400 };
      tokens += 1;
      return tokens === 1
        ? { status: 500 }
        : { body: JSON.stringify({ access_token: "second-token", expires_in: 3600 }) };
    });
    const found = await azure({ AZURE_POD_IDENTITY_AUTHORITY_HOST: service.url }, [
      "managed_identity",
    ]);
    expect(found.cloud === "azure" && found.token).toBe("second-token");
    expect(service.log).toHaveLength(3);
  });

  it("asks the metadata service once for every source of a run", async () => {
    const service = await fake((req) =>
      req.headers.metadata === "true"
        ? { body: JSON.stringify({ access_token: "mi-token", expires_in: 3600 }) }
        : { status: 400 },
    );
    const env = { AZURE_POD_IDENTITY_AUTHORITY_HOST: service.url };
    const resolve = (name: string, run: Record<string, string>) =>
      ambientCredentials({
        name,
        cloud: "azure",
        chain: ["managed_identity"],
        region: "us-east-1",
        env: run,
        network: networkSettings(run),
      });
    const sources = await Promise.all([resolve("orders", env), resolve("refunds", env)]);
    expect(sources.map((s) => s.cloud === "azure" && s.token)).toEqual(["mi-token", "mi-token"]);
    await resolve("customers", env);
    expect(service.log).toHaveLength(2);
    await resolve("orders", { ...env });
    expect(service.log).toHaveLength(4);
  });

  it("moves on when the machine has no managed identity, and says so", async () => {
    const service = await fake(() => ({
      status: 400,
      body: '{"error":"invalid_request","error_description":"Identity not found"}',
    }));
    const { code, message } = await failure(
      azure({ AZURE_POD_IDENTITY_AUTHORITY_HOST: service.url }),
    );
    expect(code).toBe("HM2053");
    expect(message).toContain(
      `managed_identity: the instance metadata service at ${service.host} has no managed identity`,
    );
  });
});

describe("ambient credential diagnostics and chain order", () => {
  it("keeps a provider's error code and drops its text, so no encoding of a secret leaks", async () => {
    const secret = "sp secret/with+chars=&";
    const entra = await fake(() => ({
      status: 401,
      body: JSON.stringify({
        error: "invalid_client",
        error_description: `AADSTS7000215: Invalid client secret provided. client_secret=${encodeURIComponent(secret)} ${Buffer.from(secret).toString("base64")}`,
      }),
    }));
    const { code, message } = await failure(
      azure(
        {
          AZURE_TENANT_ID: "t-4",
          AZURE_CLIENT_ID: "c-4",
          AZURE_CLIENT_SECRET: secret,
          AZURE_AUTHORITY_HOST: entra.url,
        },
        ["env"],
      ),
    );
    expect(code).toBe("HM2053");
    expect(message).toContain("the token request failed with 401 (invalid_client, AADSTS7000215)");
    for (const form of [
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret).toString("base64"),
    ]) {
      expect(message).not.toContain(form);
    }
    const sts = await fake(() => ({
      status: 400,
      body: "<ErrorResponse><Error><Code>InvalidIdentityToken</Code><Message>token eyJhbGciOi.payload is invalid</Message></Error></ErrorResponse>",
    }));
    const web = await failure(
      aws({
        AWS_WEB_IDENTITY_TOKEN_FILE: await file("eyJhbGciOi.payload"),
        AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/r",
        AWS_ENDPOINT_URL_STS: sts.url,
      }),
    );
    expect(web.message).toContain("STS refused the token with 400 InvalidIdentityToken");
    expect(web.message).not.toContain("payload");
  });

  it("takes the first usable source before it looks at the settings of later ones", async () => {
    const found = await aws(
      {
        AWS_ACCESS_KEY_ID: "AKIAFIRST",
        AWS_SECRET_ACCESS_KEY: "first-secret",
        AWS_EC2_METADATA_SERVICE_ENDPOINT: "ftp://not-a-metadata-service",
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://example.com/creds",
      },
      ["env", "instance", "container"],
    );
    expect(found.keyId).toBe("AKIAFIRST");
  });
});
