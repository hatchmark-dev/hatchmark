import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { installExtension, networkSettings, operatorEnvironment } from "../../src/node/network.js";
import { holdAzureEnvironment } from "../../src/node/remote.js";

const SWEEP = process.env.HM_SWEEP === "full";

const seeded = (start: number) => {
  let seed = start;
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setProxyExclusions(values: {
  NO_PROXY?: string | undefined;
  no_proxy?: string | undefined;
}) {
  for (const name of ["NO_PROXY", "no_proxy"] as const) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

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

  it("bypasses the proxy for IP literals inside NO_PROXY CIDR ranges, never for host names", () => {
    const bypass = (noProxy: string, host: string, port = 443) =>
      networkSettings({
        HTTPS_PROXY: "http://proxy.example.com:3128",
        NO_PROXY: noProxy,
      }).proxies.https?.bypass(host, port);
    const cases: [string, string, number, boolean][] = [
      ["10.0.0.0/8", "10.1.2.3", 443, true],
      ["10.0.0.0/8", "10.255.255.255", 443, true],
      ["10.0.0.0/8", "11.0.0.0", 443, false],
      ["10.0.0.0/8", "9.255.255.255", 443, false],
      ["10.0.0.0/8", "10.example.com", 443, false],
      ["10.0.0.0/8", "::ffff:10.1.2.3", 443, false],
      ["192.168.1.0/24:9000", "192.168.1.77", 9000, true],
      ["192.168.1.0/24:9000", "192.168.1.77", 443, false],
      ["0.0.0.0/0", "203.0.113.9", 443, true],
      ["0.0.0.0/0", "storage.example.com", 443, false],
      ["0.0.0.0/0", "2001:db8::1", 443, false],
      ["10.1.2.3/32", "10.1.2.3", 443, true],
      ["10.1.2.3/32", "10.1.2.4", 443, false],
      ["fd00::/8", "fd12:3456::1", 443, true],
      ["fd00::/8", "[fd12:3456::1]", 443, true],
      ["fd00::/8", "fe80::1", 80, true],
      ["fd00::/8", "fc00::1", 443, false],
      ["fd00::/8", "10.1.2.3", 443, false],
      ["[fd00::]/8:9000", "fd00::5", 9000, true],
      ["[fd00::]/8:9000", "fd00::5", 443, false],
      ["::/0", "2001:db8::1", 443, true],
      ["::/0", "10.1.2.3", 443, false],
      ["2001:db8::1/128", "2001:db8::1", 443, true],
      ["2001:db8::1/128", "2001:db8::2", 443, false],
      ["10.0.0.0/33", "10.1.2.3", 443, false],
      ["2001:db8::/129", "2001:db8::1", 443, false],
      ["10.0.0/8", "10.1.2.3", 443, false],
      ["10.0.0.0/x", "10.1.2.3", 443, false],
      ["storage.example.com/8", "storage.example.com", 443, false],
      ["[10.0.0.0/8", "10.1.2.3", 443, false],
      ["10.0.0.0]/8", "10.1.2.3", 443, false],
      ["[10.0.0.0]/8", "10.1.2.3", 443, false],
      ["[fd00::/8", "fd00::5", 443, false],
      ["fd00::]/8", "fd00::5", 443, false],
      ["10.0.0.0/8", "169.254.169.254", 80, true],
    ];
    for (const [noProxy, host, port, expected] of cases) {
      expect(bypass(noProxy, host, port), `${noProxy} ${host}:${port}`).toBe(expected);
    }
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
  it("holds the placeholder and the bundle through random interleavings and restores them after", async () => {
    const before = {
      NO_PROXY: process.env.NO_PROXY,
      no_proxy: process.env.no_proxy,
      CURL_CA_INFO: process.env.CURL_CA_INFO,
    };
    setProxyExclusions({ NO_PROXY: "operator-upper", no_proxy: "operator-lower" });
    process.env.CURL_CA_INFO = "/operator.pem";
    try {
      const random = seeded(581);
      const bundles = ["/bundles/a.pem", "/bundles/b.pem", undefined];
      const violations: string[] = [];
      await Promise.all(
        Array.from({ length: SWEEP ? 200 : 40 }, async (_, i) => {
          await pause(Math.floor(random() * 20));
          const bundle = bundles[Math.floor(random() * bundles.length)];
          const release = await holdAzureEnvironment(bundle);
          for (let step = 0; step < 3; step++) {
            if (
              process.env.NO_PROXY !== "hatchmark-held.invalid" ||
              process.env.no_proxy !== "hatchmark-held.invalid"
            ) {
              violations.push(`${i} saw the operator's NO_PROXY while held`);
            }
            if (bundle !== undefined && process.env.CURL_CA_INFO !== bundle) {
              violations.push(`${i} saw bundle ${process.env.CURL_CA_INFO}, want ${bundle}`);
            }
            await pause(Math.floor(random() * 5));
          }
          release();
          if (random() < 0.3) release();
        }),
      );
      expect(violations).toEqual([]);
      expect([process.env.NO_PROXY, process.env.no_proxy, process.env.CURL_CA_INFO]).toEqual([
        "operator-upper",
        "operator-lower",
        "/operator.pem",
      ]);
    } finally {
      setProxyExclusions(before);
      if (before.CURL_CA_INFO === undefined) delete process.env.CURL_CA_INFO;
      else process.env.CURL_CA_INFO = before.CURL_CA_INFO;
    }
  });

  it("resolves the operator's NO_PROXY in every copy and live read during concurrent and nested holds", async () => {
    const before = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    try {
      for (const operator of [
        { no_proxy: "10.0.0.1", NO_PROXY: undefined },
        { no_proxy: undefined, NO_PROXY: "10.0.0.2" },
        { no_proxy: "10.0.0.1", NO_PROXY: "10.0.0.2" },
        { no_proxy: undefined, NO_PROXY: undefined },
      ]) {
        setProxyExclusions(operator);
        const bypassed = operator.no_proxy ?? operator.NO_PROXY;
        const random = seeded(313);
        const bundles = ["/bundles/a.pem", "/bundles/b.pem", undefined];
        const wrong: string[] = [];
        const copies: Record<string, string | undefined>[] = [];
        const check = (where: string) => {
          const copy = operatorEnvironment(process.env);
          copies.push(copy);
          for (const env of [copy, process.env]) {
            const proxy = networkSettings({ ...env, HTTPS_PROXY: "http://proxy.example.com:3128" })
              .proxies.https;
            if (proxy?.bypass("hatchmark-held.invalid", 443))
              wrong.push(`${where}: placeholder bypassed`);
            if (bypassed !== undefined && !proxy?.bypass(bypassed, 443)) {
              wrong.push(`${where}: lost ${bypassed}`);
            }
            for (const other of ["10.0.0.1", "10.0.0.2"]) {
              if (other !== bypassed && proxy?.bypass(other, 443))
                wrong.push(`${where}: bypassed ${other}`);
            }
          }
        };
        await Promise.all(
          Array.from({ length: SWEEP ? 150 : 40 }, async (_, i) => {
            await pause(Math.floor(random() * 15));
            check(`${i} before`);
            const bundle = bundles[Math.floor(random() * bundles.length)];
            const release = await holdAzureEnvironment(bundle);
            check(`${i} held`);
            const nested = random() < 0.4 ? await holdAzureEnvironment(bundle) : undefined;
            await pause(Math.floor(random() * 5));
            check(`${i} nested`);
            release();
            check(`${i} released`);
            nested?.();
          }),
        );
        for (const copy of copies) {
          if (copy.no_proxy !== operator.no_proxy || copy.NO_PROXY !== operator.NO_PROXY) {
            wrong.push(`copy ${JSON.stringify([copy.no_proxy, copy.NO_PROXY])}`);
          }
        }
        expect(wrong.slice(0, 5), JSON.stringify(operator)).toEqual([]);
        expect([process.env.no_proxy, process.env.NO_PROXY]).toEqual([
          operator.no_proxy,
          operator.NO_PROXY,
        ]);
      }
    } finally {
      setProxyExclusions(before);
    }
  });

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
