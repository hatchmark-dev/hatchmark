import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { operatorEnvironment } from "../../src/node/network.js";
import { holdAzureEnvironment } from "../../src/node/remote.js";
import { closeFakes, fake, testProxy } from "./ambient.fakes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, "..", "..", "src");
const scratch = path.join(
  here,
  "..",
  "..",
  "node_modules",
  ".cache",
  `hm-child-environment-${process.pid}`,
);
afterAll(async () => {
  await closeFakes();
  await rm(scratch, { recursive: true, force: true });
});

async function sources(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(at);
      return Promise.resolve(entry.name.endsWith(".ts") ? [at] : []);
    }),
  );
  return nested.flat();
}

function callArguments(text: string, open: number): string {
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === "(") depth += 1;
    if (text[at] === ")") depth -= 1;
    if (depth === 0) return text.slice(open, at + 1);
  }
  return text.slice(open);
}

const CHILD = `
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteStore } from "${path.join(src, "node/remote.ts")}";
const root = await mkdtemp(join(tmpdir(), "hm-child-"));
const source = { type: "csv", path: "s3://shop/orders.csv", storage: { key_id_env: "K", secret_env: "S", endpoint: process.env.HM_S3, url_style: "path", use_ssl: false } };
const code = await createRemoteStore({ root, env: process.env, readOnly: true })
  .copy("s", source)
  .then(() => "ok", (error) => error.code);
console.log(code);
`;

const PROCESS_MODULES = /["'`](?:node:)?(?:child_process|worker_threads|cluster)["'`]/g;
const STATIC_IMPORT = /import\s*\{([^}]*)\}\s*from\s*"node:(?:child_process|worker_threads)"/g;

function spawnViolations(text: string): { spawns: string[]; violations: string[] } {
  const violations: string[] = [];
  const allowed = [...text.matchAll(STATIC_IMPORT)];
  const specifiers = [...text.matchAll(PROCESS_MODULES)].length;
  if (specifiers !== allowed.length) {
    violations.push(
      'reaches child_process, worker_threads or cluster other than through import { … } from "node:child_process" or "node:worker_threads"',
    );
  }
  if (text.includes("...process.env")) violations.push("spreads process.env");
  const imported = allowed.flatMap((found) =>
    (found[1] ?? "")
      .split(",")
      .map(
        (name) =>
          name
            .trim()
            .split(/\s+as\s+/)
            .pop() ?? "",
      )
      .filter((name) => name !== "" && !name.startsWith("type ")),
  );
  const spawns: string[] = [];
  if (imported.length === 0) return { spawns, violations };
  const calls = new RegExp(`(?<![.\\w])(?:new\\s+)?(?:${imported.join("|")})\\s*\\(`, "g");
  for (const match of text.matchAll(calls)) {
    spawns.push(match[0]);
    const call = callArguments(text, match.index + match[0].length - 1);
    if (!/\benv:\s*(?:\{\s*\.\.\.)?operatorEnvironment\(/.test(call)) {
      violations.push(`${match[0]} passes no environment from operatorEnvironment`);
    }
  }
  return { spawns, violations };
}

describe("environments handed to child processes", () => {
  it("come from operatorEnvironment at every spawn in src", async () => {
    const spawns: string[] = [];
    for (const file of await sources(src)) {
      const found = spawnViolations(await readFile(file, "utf8"));
      expect(found.violations, path.relative(src, file)).toEqual([]);
      spawns.push(...found.spawns);
    }
    expect(spawns.length).toBeGreaterThan(0);
  });

  it("catches every way of reaching a child process without operatorEnvironment", () => {
    const ok = `import { spawn } from "node:child_process";\nspawn(a, b, { env: operatorEnvironment(process.env) });`;
    expect(spawnViolations(ok)).toEqual({ spawns: ["spawn("], violations: [] });
    for (const text of [
      `import { spawn } from "node:child_process";\nspawn(a, b);`,
      `import { spawn as run } from "node:child_process";\nrun(a, b, { env: process.env });`,
      `import { Worker } from "node:worker_threads";\nnew Worker(file);`,
      `import { spawn } from "child_process";\nspawn(a, b, { env: operatorEnvironment(process.env) });`,
      `import cp from "node:child_process";\ncp.spawn(a, b);`,
      `import * as cp from "node:child_process";\ncp.fork(a);`,
      `const { spawn } = await import("node:child_process");\nspawn(a, b);`,
      `const cp = await import("child_process");`,
      `const require = createRequire(import.meta.url);\nrequire("node:child_process").exec("x");`,
      `createRequire(import.meta.url)("child_process").spawn(a);`,
      `import cluster from "node:cluster";\ncluster.fork();`,
      `import { fork } from "cluster";\nfork();`,
      `run(a, { env: { ...process.env, X: "1" } });`,
    ]) {
      expect(spawnViolations(text).violations, text).not.toEqual([]);
    }
  });

  it("keep the operator's NO_PROXY for a child started while an Azure read holds it", async () => {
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
    const store = await fake(() => ({ status: 403 }));
    const corporate = await testProxy(() => 407);
    const run = (env: Record<string, string | undefined>) =>
      new Promise<string>((resolve, reject) =>
        execFile(process.execPath, [bundled], { env }, (error, stdout) =>
          error === null ? resolve(stdout.trim()) : reject(error),
        ),
      );
    const baseline = await run({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      K: "child-fixture-key",
      S: "child-fixture-secret",
      HM_S3: store.host,
    });
    expect(baseline).toBe("HM2048");
    const names = ["NO_PROXY", "no_proxy", "http_proxy", "HTTPS_PROXY", "K", "S", "HM_S3"];
    const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    Object.assign(process.env, {
      no_proxy: "127.0.0.1",
      http_proxy: corporate.url,
      HTTPS_PROXY: corporate.url,
      K: "child-fixture-key",
      S: "child-fixture-secret",
      HM_S3: store.host,
    });
    delete process.env.NO_PROXY;
    try {
      const release = await holdAzureEnvironment(undefined);
      let raw: string;
      let normalized: string;
      try {
        raw = await run(Object.assign({}, process.env));
        const contacts = corporate.log.length;
        normalized = await run(operatorEnvironment(process.env));
        expect(corporate.log.map((l) => l.line)).toHaveLength(contacts);
      } finally {
        release();
      }
      expect([raw, normalized]).toEqual(["HM2056", "HM2048"]);
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
