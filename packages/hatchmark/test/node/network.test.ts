import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { installExtension, networkSettings, operatorEnvironment } from "../../src/node/network.js";
import { holdAzureEnvironment } from "../../src/node/remote.js";

describe("network settings", () => {
  it("reads no proxy without the standard variables, and never ALL_PROXY", () => {
    expect(networkSettings({ ALL_PROXY: "http://p:1", all_proxy: "http://p:1" })).toEqual({
      ambientForbidden: false,
      secrets: [],
      proxies: {},
    });
  });

  it("takes proxies as curl does: https_proxy, then HTTPS_PROXY, and http_proxy only", () => {
    const pick = (env: Record<string, string>) => {
      const { https, http } = networkSettings(env).proxies;
      return [https, http].flatMap((proxy) =>
        proxy === undefined
          ? [undefined, undefined]
          : ["label" in proxy ? proxy.label : proxy.problem, proxy.variable],
      );
    };
    expect(pick({ HTTPS_PROXY: "http://s:1", HTTP_PROXY: "http://h:2" })).toEqual([
      "http://s:1",
      "HTTPS_PROXY",
      undefined,
      undefined,
    ]);
    expect(pick({ http_proxy: "http://lh:2" })).toEqual([
      undefined,
      undefined,
      "http://lh:2",
      "http_proxy",
    ]);
    expect(
      pick({
        https_proxy: "http://ls:1",
        HTTPS_PROXY: "http://s:1",
        http_proxy: "http://lh:2",
        HTTP_PROXY: "http://h:2",
      }),
    ).toEqual(["http://ls:1", "https_proxy", "http://lh:2", "http_proxy"]);
    expect(pick({ https_proxy: " ", HTTPS_PROXY: "http://s:1" })).toEqual([
      "http://s:1",
      "HTTPS_PROXY",
      undefined,
      undefined,
    ]);
    expect(pick({ HTTP_PROXY: "http://h:2" })).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("parses a proxy with its user and password, keeping them out of the label", () => {
    const proxy = networkSettings({
      HTTPS_PROXY: "http://build%40corp:s%3Acret@Proxy.Example.com:3128",
    }).proxies.https;
    expect(proxy).toMatchObject({
      host: "proxy.example.com",
      port: 3128,
      label: "http://proxy.example.com:3128",
      username: "build@corp",
      password: "s:cret",
      authorization: `Basic ${Buffer.from("build@corp:s:cret").toString("base64")}`,
    });
    expect(networkSettings({ http_proxy: "proxy.example.com:8080" }).proxies.http).toMatchObject({
      host: "proxy.example.com",
      port: 8080,
    });
    expect(networkSettings({ HTTPS_PROXY: "http://proxy.example.com:8080" }).secrets).toEqual([]);
    expect(
      networkSettings({ HTTPS_PROXY: "http://u:one@p:1", http_proxy: "http://u:two@p:2" }).secrets,
    ).toEqual(["one", "two"]);
  });

  it("keeps a proxy URL that is not http:// as unusable instead of failing, its password hidden", () => {
    for (const value of [
      "https://proxy.example.com",
      "socks5://proxy.example.com:1080",
      "http://proxy.example.com/path",
    ]) {
      for (const [variable, scheme] of [
        ["HTTPS_PROXY", "https"],
        ["https_proxy", "https"],
        ["http_proxy", "http"],
      ] as const) {
        const proxy = networkSettings({ [variable]: value }).proxies[scheme];
        expect(proxy, `${variable}=${value}`).toMatchObject({
          variable,
          problem: `${variable} is not an http:// proxy URL`,
        });
      }
    }
    expect(networkSettings({ HTTPS_PROXY: "socks5://u:sock-secret@p:1080" }).secrets).toEqual([
      "sock-secret",
    ]);
    for (const value of ["http://u:bad%zzsecret@p:1", "http://bad%e0user:pw@p:1"]) {
      const settings = networkSettings({ HTTPS_PROXY: value, http_proxy: value });
      for (const proxy of [settings.proxies.https, settings.proxies.http]) {
        expect(proxy, value).toMatchObject({
          problem: expect.stringContaining("not valid percent-encoding"),
        });
      }
    }
    expect(networkSettings({ HTTPS_PROXY: "http://u:bad%zzsecret@p:1" }).secrets).toEqual([
      "bad%zzsecret",
    ]);
  });

  it("fails an extension install with HM2056 only when it must download through an unusable proxy", async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    try {
      await installExtension(
        connection,
        "json",
        networkSettings({ HTTPS_PROXY: "socks5://p:1080" }),
      );
      await installExtension(
        connection,
        "json",
        networkSettings({ http_proxy: "socks5://p:1080" }),
      );
      await expect(
        installExtension(
          connection,
          "hm_no_such_ext",
          networkSettings({ http_proxy: "socks5://p:1080" }),
        ),
      ).rejects.toMatchObject({
        code: "HM2056",
        message: "http_proxy is not an http:// proxy URL",
      });
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  });

  it("bypasses the proxy for NO_PROXY entries and for link-local hosts", () => {
    const proxy = networkSettings({
      HTTPS_PROXY: "http://proxy.example.com:3128",
      NO_PROXY: ".internal.example.com, s3.us-east-2.amazonaws.com,10.0.0.5:9000 [fd00::1]",
    }).proxies.https;
    const bypass = (host: string, port = 443) => proxy?.bypass(host, port);
    expect(bypass("data.internal.example.com")).toBe(true);
    expect(bypass("internal.example.com")).toBe(true);
    expect(bypass("notinternal.example.com")).toBe(false);
    expect(bypass("shop.s3.us-east-2.amazonaws.com")).toBe(true);
    expect(bypass("S3.US-EAST-2.AMAZONAWS.COM")).toBe(true);
    expect(bypass("s3.us-west-2.amazonaws.com")).toBe(false);
    expect(bypass("10.0.0.5", 9000)).toBe(true);
    expect(bypass("10.0.0.5", 443)).toBe(false);
    expect(bypass("110.0.0.5", 9000)).toBe(false);
    expect(bypass("[fd00::1]")).toBe(true);
    expect(bypass("169.254.169.254", 80)).toBe(true);
    expect(bypass("169.254.170.2", 80)).toBe(true);
    expect(bypass("fd00:ec2::23", 80)).toBe(true);
    expect(bypass("fd00:ec2::254", 80)).toBe(true);
    expect(bypass("[fd00:ec2::254]", 80)).toBe(true);
    expect(bypass("::ffff:169.254.169.254", 80)).toBe(true);
    expect(bypass("example.com")).toBe(false);
    const all = networkSettings({ http_proxy: "http://p:1", NO_PROXY: "*" }).proxies.http;
    expect(all?.bypass("example.com", 80)).toBe(true);
  });

  it("forbids ambient credentials when HATCHMARK_NO_AMBIENT_CREDENTIALS has any value", () => {
    expect(networkSettings({ HATCHMARK_NO_AMBIENT_CREDENTIALS: "1" }).ambientForbidden).toBe(true);
    expect(networkSettings({ HATCHMARK_NO_AMBIENT_CREDENTIALS: "true" }).ambientForbidden).toBe(
      true,
    );
    expect(networkSettings({ HATCHMARK_NO_AMBIENT_CREDENTIALS: "" }).ambientForbidden).toBe(false);
  });
});

describe("the Azure certificate bundle", () => {
  it("runs reads with the same bundle together and restores the old value after the last", async () => {
    const before = process.env.CURL_CA_INFO;
    const first = await holdAzureEnvironment("/bundles/a.pem");
    const second = await holdAzureEnvironment("/bundles/a.pem");
    first();
    first();
    expect(process.env.CURL_CA_INFO).toBe("/bundles/a.pem");
    second();
    expect(process.env.CURL_CA_INFO).toBe(before);
  });

  it("makes a read with another bundle, or none, wait until every holder has released, in either order", async () => {
    const before = process.env.CURL_CA_INFO;
    for (const order of [
      ["a", "b"],
      ["b", "a"],
    ]) {
      const held = {
        a: await holdAzureEnvironment("/bundles/a.pem"),
        b: await holdAzureEnvironment("/bundles/a.pem"),
      };
      const seen: (string | undefined)[] = [];
      const other = holdAzureEnvironment("/bundles/c.pem").then((release) => {
        seen.push(process.env.CURL_CA_INFO);
        return release;
      });
      const none = holdAzureEnvironment(undefined);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(seen).toEqual([]);
      held[order[0] as "a" | "b"]();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(seen).toEqual([]);
      expect(process.env.CURL_CA_INFO).toBe("/bundles/a.pem");
      held[order[1] as "a" | "b"]();
      const releaseOther = await other;
      expect(seen).toEqual(["/bundles/c.pem"]);
      releaseOther();
      const releaseNone = await none;
      expect(process.env.CURL_CA_INFO).toBe(before);
      releaseNone();
    }
    expect(process.env.CURL_CA_INFO).toBe(before);
  });
});

describe("NO_PROXY and extension downloads", () => {
  it("keeps a copy taken during one Azure read on that read's NO_PROXY during a later read", async () => {
    const before = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    const bypass = (env: Record<string, string | undefined>) =>
      networkSettings({ ...env, http_proxy: "http://proxy.example.com:3128" }).proxies.http?.bypass(
        "127.0.0.1",
        80,
      );
    try {
      delete process.env.NO_PROXY;
      process.env.no_proxy = "127.0.0.1";
      const releaseA = await holdAzureEnvironment(undefined);
      const captured = operatorEnvironment(process.env);
      releaseA();
      process.env.no_proxy = "localhost";
      const releaseB = await holdAzureEnvironment(undefined);
      expect(bypass(captured)).toBe(true);
      expect(bypass(process.env)).toBe(false);
      releaseB();
      expect(process.env.no_proxy).toBe("localhost");
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("keeps the operator's NO_PROXY for settings read from the environment while an Azure read holds it", async () => {
    const bypass = (env: Record<string, string | undefined>) =>
      networkSettings({ ...env, http_proxy: "http://proxy.example.com:3128" }).proxies.http?.bypass(
        "127.0.0.1",
        80,
      );
    for (const operator of [
      { NO_PROXY: "localhost", no_proxy: "127.0.0.1" },
      { NO_PROXY: "127.0.0.1", no_proxy: undefined },
      { NO_PROXY: undefined, no_proxy: undefined },
    ]) {
      const before = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
      for (const [name, value] of Object.entries(operator)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      try {
        const expected = operator.no_proxy !== undefined || operator.NO_PROXY !== undefined;
        const release = await holdAzureEnvironment(undefined);
        const during = operatorEnvironment(process.env);
        expect(bypass(process.env)).toBe(expected);
        expect({ NO_PROXY: during.NO_PROXY, no_proxy: during.no_proxy }).toEqual(operator);
        release();
        expect(bypass(during)).toBe(expected);
        expect({ NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }).toEqual(
          operator,
        );
        expect(Object.hasOwn(process.env, "no_proxy")).toBe(operator.no_proxy !== undefined);
      } finally {
        for (const [name, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    }
  });

  it("takes no_proxy, then NO_PROXY, for both proxies", () => {
    const bypass = (env: Record<string, string>) => {
      const { https, http } = networkSettings({
        HTTPS_PROXY: "http://proxy.example.com:3128",
        http_proxy: "http://proxy.example.com:3128",
        ...env,
      }).proxies;
      return [https?.bypass("localhost", 443), http?.bypass("localhost", 80)];
    };
    expect(bypass({ NO_PROXY: "localhost" })).toEqual([true, true]);
    expect(bypass({ no_proxy: "localhost" })).toEqual([true, true]);
    expect(bypass({ no_proxy: "example.org", NO_PROXY: "localhost" })).toEqual([false, false]);
    expect(bypass({})).toEqual([false, false]);
  });

  it("leaves no proxy password in DuckDB's settings after an extension install, even a failed one", async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    try {
      await installExtension(
        connection,
        "json",
        networkSettings({ http_proxy: "http://build:proxy-password-1@127.0.0.1:9" }),
      ).catch(() => undefined);
      const rows = (
        await connection.runAndReadAll(
          "SELECT value FROM duckdb_settings() WHERE name LIKE 'http_proxy%'",
        )
      ).getRows();
      expect(JSON.stringify(rows)).not.toMatch(/proxy-password-1|build|127\.0\.0\.1:9/);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  });
});
