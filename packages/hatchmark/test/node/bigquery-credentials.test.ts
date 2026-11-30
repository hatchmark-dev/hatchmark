import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { singleStatement } from "../../src/node/database.js";
import { createDatabaseStore } from "../../src/node/index.js";
import { cliRun, credential, project, tempDir } from "./bigquery-harness.js";

vi.setConfig({ testTimeout: 120_000 });

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pemLines = pem.split("\n").filter((l) => l.length >= 16 && !l.startsWith("-----"));
const key = JSON.stringify({
  type: "service_account",
  project_id: "acme-analytics",
  private_key_id: "hm" + "0".repeat(38),
  private_key: pem,
  client_email: "nobody@acme-analytics.iam.gserviceaccount.com",
  client_id: "1",
  token_uri: "https://oauth2.googleapis.com/token",
});

async function describeWith(value: string) {
  const root = await project({ table: "sales.orders" }, {}, {});
  const store = createDatabaseStore({ root, env: credential(value) });
  try {
    await store.describe("sales", {
      type: "bigquery",
      env: "HM_BQ_CREDENTIAL",
      project: "acme-analytics",
      table: "sales.orders",
    } as never);
    return undefined;
  } catch (error) {
    return error as { code: string; message: string };
  } finally {
    await store.close();
  }
}

describe("a credential mistaken for a file path is never printed", () => {
  for (const [label, value] of [
    ["key JSON with the quotes docker --env-file keeps", `'${key}'`],
    ["a PEM private key on its own", pem],
    [
      "an authorized user refresh token",
      "1//0gHmFakeRefreshTokenForReviewOnly-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    ],
  ] as const) {
    it(label, async () => {
      const error = await describeWith(value);
      expect(error?.code).toBe("HM2041");
      expect(error?.message).not.toContain(value.trim());
      for (const line of pemLines) expect(error?.message).not.toContain(line);
      const root = await project({ table: "sales.orders" }, {}, {});
      for (const args of [["check"], ["check", "--json"]]) {
        const out = await cliRun(root, args, credential(value));
        expect(out.all).not.toContain(value.trim());
        for (const line of pemLines) expect(out.all).not.toContain(line);
      }
    });
  }
});

describe("an empty or partial named credential never falls back to ambient credentials", () => {
  for (const [label, value] of [
    ["whitespace only", "   "],
    [
      "authorized_user without refresh_token",
      JSON.stringify({
        type: "authorized_user",
        client_id: "x.apps.googleusercontent.com",
        client_secret: "hm-client-secret-0000000",
      }),
    ],
    [
      "service_account without private_key",
      JSON.stringify({ type: "service_account", client_email: "a@b.iam.gserviceaccount.com" }),
    ],
    [
      "external_account without credential_source",
      JSON.stringify({
        type: "external_account",
        audience: "//iam.googleapis.com/x",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: "https://sts.googleapis.com/v1/token",
      }),
    ],
  ] as const) {
    it(label, async () => {
      const hits: string[] = [];
      const server = createServer((req, res) => {
        hits.push(`${req.method} ${req.url}`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"error":"invalid_request"}');
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const dir = await tempDir();
      const adc = path.join(dir, "application_default_credentials.json");
      await writeFile(
        adc,
        JSON.stringify({
          type: "external_account",
          audience:
            "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/p",
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          token_url: `http://127.0.0.1:${port}/token`,
          credential_source: { url: `http://127.0.0.1:${port}/subject`, format: { type: "text" } },
        }),
      );
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", adc);
      vi.stubEnv("CLOUDSDK_CONFIG", dir);
      vi.stubEnv("GCE_METADATA_HOST", `127.0.0.1:${port}`);
      vi.stubEnv("GCE_METADATA_ROOT", `127.0.0.1:${port}`);
      try {
        const error = await describeWith(value);
        expect(error?.code).toBe("HM2041");
        expect(error?.message).not.toMatch(/\*\*\*.\*\*\*.\*\*\*/);
        expect(hits).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        server.close();
      }
    });
  }
});

describe("GoogleSQL raw strings keep backslash pairs when lexing", () => {
  it("reads a script hidden behind r'\\' as more than one statement", () => {
    const script = "SELECT r'\\' AS a, ' AS b; DROP TABLE hatchmark_ci.x; SELECT r'\\'' AS c";
    expect(singleStatement("bigquery", script)).toBeUndefined();
    expect(singleStatement("bigquery", "SELECT r'a\\'b' AS a")).toBe("SELECT r'a\\'b' AS a");
  });
});
