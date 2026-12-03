import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { closeFakes, fake, testProxy } from "./ambient.fakes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = path.join(
  here,
  "..",
  "..",
  "node_modules",
  ".cache",
  `hm-env-proxy-${process.pid}`,
);
afterAll(async () => {
  await closeFakes();
  await rm(scratch, { recursive: true, force: true });
});

const CHILD = `
import { get } from "node:http";
import { connect } from "node:net";
import { ambientCredentials } from "${path.join(here, "../../src/node/credentials.ts")}";
import { startEgressGuard } from "${path.join(here, "../../src/node/egress.ts")}";
import { networkSettings } from "${path.join(here, "../../src/node/network.ts")}";
const env = { ...process.env };
let credential;
try {
  credential = (await ambientCredentials({ name: "s", cloud: "aws", chain: ["container"], region: "us-east-1", env, network: networkSettings(env) })).keyId;
} catch (error) {
  credential = error.code;
}
const allowed = process.env.HM_ALLOWED;
const guard = await startEgressGuard([allowed]);
const [host, port] = guard.proxy.split(":");
const status = await new Promise((resolve) => {
  const socket = connect(Number(port), host, () =>
    socket.write("GET http://" + allowed + "/x HTTP/1.1\\r\\nHost: " + allowed + "\\r\\nConnection: close\\r\\n\\r\\n"),
  );
  let answer = "";
  socket.on("data", (chunk) => { answer += chunk; });
  socket.on("end", () => resolve(answer.split(" ")[1]));
});
await guard.close();
const control = await new Promise((resolve) =>
  get("http://" + allowed + "/control", (res) => { res.resume(); resolve(String(res.statusCode)); }).on("error", (error) => resolve(error.code)),
);
console.log(JSON.stringify({ credential, status, control }));
`;

const run = (file: string, env: Record<string, string>) =>
  new Promise<string>((resolve, reject) =>
    execFile(process.execPath, ["--use-env-proxy", file], { env }, (error, stdout) =>
      error === null ? resolve(stdout) : reject(error),
    ),
  );

describe.skipIf(!process.allowedNodeEnvironmentFlags.has("--use-env-proxy"))(
  "Node's own environment proxy",
  () => {
    it("never takes over the credential agent or the guard's direct routes", async () => {
      await mkdir(scratch, { recursive: true });
      const entry = path.join(scratch, "child.ts");
      const bundled = path.join(scratch, "child.mjs");
      await writeFile(entry, CHILD);
      await build({
        entryPoints: [entry],
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        alias: { "@hatchmark/render": path.join(here, "../../../render/src") },
        outfile: bundled,
        logLevel: "silent",
      });
      const agent = await fake((req) =>
        req.headers.authorization === "container-token"
          ? {
              body: JSON.stringify({
                AccessKeyId: "AKIADIRECT",
                SecretAccessKey: "s",
                Token: "t",
                Expiration: "2099-01-01T00:00:00Z",
              }),
            }
          : { status: 401 },
      );
      const fixture = await fake(() => ({ body: "ok" }));
      const corporate = await testProxy(() => 407);
      const out = await run(bundled, {
        PATH: process.env.PATH ?? "",
        HTTP_PROXY: corporate.url,
        http_proxy: corporate.url,
        HTTPS_PROXY: corporate.url,
        NO_PROXY: "",
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `${agent.url}/creds`,
        AWS_CONTAINER_AUTHORIZATION_TOKEN: "container-token",
        HM_ALLOWED: fixture.host,
      });
      expect(JSON.parse(out)).toEqual({ credential: "AKIADIRECT", status: "200", control: "407" });
      expect(agent.log).toHaveLength(1);
      expect(fixture.log).toHaveLength(1);
      expect(corporate.log.map((l) => l.line)).toEqual([`GET http://${fixture.host}/control`]);
    });
  },
);
