import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { type BrowserContext, type BrowserContextOptions, chromium } from "playwright-core";
import { operatorEnvironment } from "../node/network.js";

export type BrowserSource = "HATCHMARK_BROWSER" | "chromium-headless-shell" | "chrome" | "msedge";

export interface LaunchedBrowser {
  context: BrowserContext;
  source: BrowserSource;
}

export type LaunchResult =
  | { ok: true; launched: LaunchedBrowser }
  | { ok: false; reason: string; installable: boolean };

const CHANNELS = ["chrome", "msedge"] as const;

/**
 * Finds a Chromium to render with: the executable HATCHMARK_BROWSER names, else Playwright's
 * Chromium headless shell when it is already downloaded, else an installed Chrome or Edge. Every
 * attempt keeps its profile and artifacts under dir, which the caller owns and removes.
 */
export async function launchBrowser(
  env: Readonly<Record<string, string | undefined>>,
  dir: string,
  options: BrowserContextOptions,
): Promise<LaunchResult> {
  let attempt = 0;
  const launch = (target: { executablePath?: string; channel?: string }) => {
    attempt++;
    const settings = { ...options, ...target, artifactsDir: path.join(dir, "artifacts") };
    return chromium.launchPersistentContext(path.join(dir, `profile-${attempt}`), settings);
  };
  const explicit = env.HATCHMARK_BROWSER;
  if (explicit) {
    try {
      const context = await launch({ executablePath: explicit });
      return { ok: true, launched: { context, source: "HATCHMARK_BROWSER" } };
    } catch (error) {
      return {
        ok: false,
        installable: false,
        reason: `HATCHMARK_BROWSER is set to ${explicit}, which did not start as a Chromium-based browser: ${firstLine(error)}`,
      };
    }
  }
  try {
    const context = await launch({});
    return { ok: true, launched: { context, source: "chromium-headless-shell" } };
  } catch {}
  for (const channel of CHANNELS) {
    try {
      const context = await launch({ channel });
      return { ok: true, launched: { context, source: channel } };
    } catch {}
  }
  return {
    ok: false,
    installable: true,
    reason: "found no Chrome, Edge or Chromium headless shell on this machine",
  };
}

/** Downloads Playwright's Chromium headless shell into its shared browser cache. */
export async function installHeadlessShell(
  log: (text: string) => void,
  dir: string,
): Promise<void> {
  const root = path.dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
  const child = spawn(
    process.execPath,
    [path.join(root, "cli.js"), "install", "chromium-headless-shell"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...operatorEnvironment(process.env), TMPDIR: dir, TMP: dir, TEMP: dir },
    },
  );
  child.stdout.on("data", (chunk: Buffer) => log(chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => log(chunk.toString()));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0) throw new Error(`the Chromium headless shell download exited with code ${code}`);
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}
