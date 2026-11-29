import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium } from "playwright-core";

export type BrowserSource = "HATCHMARK_BROWSER" | "chromium-headless-shell" | "chrome" | "msedge";

export interface LaunchedBrowser {
  browser: Browser;
  source: BrowserSource;
}

export type LaunchResult =
  | { ok: true; launched: LaunchedBrowser }
  | { ok: false; reason: string; installable: boolean };

const CHANNELS = ["chrome", "msedge"] as const;
const TEMP_VARIABLES = ["TMPDIR", "TMP", "TEMP"] as const;

let scratch:
  | { dir: string; users: number; saved: (readonly [string, string | undefined])[] }
  | undefined;

/**
 * Runs work with the temporary directory pointed at a fresh one that is removed once the last
 * concurrent caller finishes. Playwright creates a profile and an artifacts directory under it for
 * every launch attempt and leaves them behind when the launch fails.
 */
export async function withScratchTemp<T>(work: () => Promise<T>): Promise<T> {
  if (scratch === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-render-"));
    if (scratch === undefined) {
      scratch = { dir, users: 0, saved: TEMP_VARIABLES.map((name) => [name, process.env[name]]) };
      for (const name of TEMP_VARIABLES) process.env[name] = dir;
    } else {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const held = scratch;
  held.users++;
  try {
    return await work();
  } finally {
    held.users--;
    if (held.users === 0 && scratch === held) {
      scratch = undefined;
      for (const [name, value] of held.saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(held.dir, { recursive: true, force: true });
    }
  }
}

/**
 * Finds a Chromium to render with: the executable HATCHMARK_BROWSER names, else Playwright's
 * Chromium headless shell when it is already downloaded, else an installed Chrome or Edge.
 */
export async function launchBrowser(
  env: Readonly<Record<string, string | undefined>>,
): Promise<LaunchResult> {
  const explicit = env.HATCHMARK_BROWSER;
  if (explicit) {
    try {
      const browser = await chromium.launch({ executablePath: explicit });
      return { ok: true, launched: { browser, source: "HATCHMARK_BROWSER" } };
    } catch (error) {
      return {
        ok: false,
        installable: false,
        reason: `HATCHMARK_BROWSER is set to ${explicit}, which did not start as a Chromium-based browser: ${firstLine(error)}`,
      };
    }
  }
  try {
    const browser = await chromium.launch();
    return { ok: true, launched: { browser, source: "chromium-headless-shell" } };
  } catch {}
  for (const channel of CHANNELS) {
    try {
      const browser = await chromium.launch({ channel });
      return { ok: true, launched: { browser, source: channel } };
    } catch {}
  }
  return {
    ok: false,
    installable: true,
    reason: "found no Chrome, Edge or Chromium headless shell on this machine",
  };
}

/** Downloads Playwright's Chromium headless shell into its shared browser cache. */
export async function installHeadlessShell(log: (text: string) => void): Promise<void> {
  const root = path.dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
  const child = spawn(
    process.execPath,
    [path.join(root, "cli.js"), "install", "chromium-headless-shell"],
    { stdio: ["ignore", "pipe", "pipe"] },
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
