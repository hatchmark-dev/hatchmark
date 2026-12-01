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

describe("environments handed to child processes", () => {
  it("come from operatorEnvironment at every spawn in src", async () => {
    const spawns: string[] = [];
    for (const file of await sources(src)) {
      const text = await readFile(file, "utf8");
      const imported = [
        ...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:(?:child_process|worker_threads)"/g),
      ].flatMap((found) =>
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
      expect(text, path.relative(src, file)).not.toMatch(
        /import\s+(?:\*\s+as\s+)?\w+\s+from\s*"node:(?:child_process|worker_threads)"/,
      );
      if (imported.length === 0) continue;
      const calls = new RegExp(`(?<![.\\w])(?:new\\s+)?(?:${imported.join("|")})\\s*\\(`, "g");
      for (const match of text.matchAll(calls)) {
        const call = callArguments(text, match.index + match[0].length - 1);
        const where = `${path.relative(src, file)}: ${match[0]}`;
        spawns.push(where);
        expect(call, where).toMatch(/\benv:\s*(?:\{\s*\.\.\.)?operatorEnvironment\(/);
      }
      expect(text.includes("...process.env"), path.relative(src, file)).toBe(false);
    }
    expect(spawns.length).toBeGreaterThan(0);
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
