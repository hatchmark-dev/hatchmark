import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { CONFIG_FILE } from "../spec/index.js";
import { VERSION } from "../version.js";
import type { CliIO } from "./io.js";

export const TELEMETRY_URL = "https://api.hatchmark.dev/v1/telemetry";
export const MAX_CODES = 20;
export const MAX_QUEUE = 100;
export const SEND_INTERVAL_MS = 60 * 60 * 1000;
const MAX_DURATION_MS = 2 ** 31 - 1;
const LOCK_STALE_MS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const COMMAND = /^[a-z][a-z-]{0,31}$/;
const CODE = /^HM\d{4}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const OS = /^[a-z0-9]{1,16}$/;

export const TELEMETRY_NOTICE = [
  "Hatchmark collects anonymous usage data: the command, error codes, version, OS, duration and",
  "whether an AI agent ran it, with a random ID, sent at most once an hour. It never sends your",
  "specs, data, SQL, paths or project names. Nothing was sent this time. Turn it off with",
  "`hatchmark telemetry disable`, HATCHMARK_TELEMETRY_DISABLED=1 or DO_NOT_TRACK=1.",
  "Details: hatchmark docs telemetry",
].join("\n");

/** One command's event, as docs/telemetry.md publishes it. */
export interface TelemetryEvent {
  command: string | null;
  codes: string[];
  version: string;
  os: string;
  duration_ms: number;
  agent: boolean;
}

/** The request body docs/telemetry.md publishes. */
export interface TelemetryBatch {
  id: string;
  events: TelemetryEvent[];
}

export type TelemetryOff =
  | "DO_NOT_TRACK"
  | "HATCHMARK_TELEMETRY_DISABLED"
  | "hatchmark.yaml"
  | "hatchmark telemetry disable"
  | "unreadable setting";

type Env = Readonly<Record<string, string | undefined>>;

export interface StoredState {
  enabled: boolean;
  id?: string;
  sent_at?: number;
  queue?: TelemetryEvent[];
}

function isSet(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false";
}

export function configDir(env: Env, platform: string = process.platform): string | undefined {
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "hatchmark");
  if (platform === "win32" && env.APPDATA) return path.join(env.APPDATA, "hatchmark");
  const home = env.HOME || env.USERPROFILE;
  return home ? path.join(home, ".config", "hatchmark") : undefined;
}

export function stateFile(env: Env): string | undefined {
  const dir = configDir(env);
  return dir === undefined ? undefined : path.join(dir, "telemetry.json");
}

export function validEvent(value: unknown): TelemetryEvent | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { command, codes, version, os, duration_ms, agent } = value as Record<string, unknown>;
  if (command !== null && (typeof command !== "string" || !COMMAND.test(command))) return undefined;
  if (
    !Array.isArray(codes) ||
    codes.length > MAX_CODES ||
    !codes.every((code) => typeof code === "string" && CODE.test(code))
  ) {
    return undefined;
  }
  if (typeof version !== "string" || version.length > 64 || !SEMVER.test(version)) return undefined;
  if (typeof os !== "string" || !OS.test(os)) return undefined;
  if (
    typeof duration_ms !== "number" ||
    !Number.isInteger(duration_ms) ||
    duration_ms < 0 ||
    duration_ms > MAX_DURATION_MS
  ) {
    return undefined;
  }
  if (typeof agent !== "boolean") return undefined;
  return { command, codes: [...(codes as string[])], version, os, duration_ms, agent };
}

type ReadState = StoredState | "missing" | "unreadable";

async function readState(file: string | undefined): Promise<ReadState> {
  if (file === undefined) return "missing";
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return "unreadable";
    const { enabled, id, sent_at, queue } = value as Record<string, unknown>;
    if (typeof enabled !== "boolean") return "unreadable";
    if (enabled && (typeof id !== "string" || !UUID.test(id))) return "unreadable";
    const events = Array.isArray(queue)
      ? queue.map(validEvent).filter((e): e is TelemetryEvent => e !== undefined)
      : [];
    return {
      enabled,
      ...(typeof id === "string" && UUID.test(id) ? { id } : {}),
      ...(typeof sent_at === "number" && Number.isFinite(sent_at) ? { sent_at } : {}),
      queue: events.slice(-MAX_QUEUE),
    };
  } catch {
    return "unreadable";
  }
}

export async function writeState(file: string, state: StoredState): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

async function lockTakenAt(lock: string): Promise<number | undefined> {
  try {
    const takenAt = Number(await readFile(lock, "utf8"));
    return takenAt > 0 ? takenAt : (await stat(lock)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function takeLock(lock: string): Promise<boolean> {
  const written = `${lock}.${randomUUID()}`;
  await writeFile(written, String(Date.now()), { mode: 0o600 });
  try {
    await link(written, lock);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(written, { force: true });
  }
}

async function breakStaleLock(lock: string, staleTakenAt: number): Promise<void> {
  const breaker = `${lock}.break`;
  if (!(await takeLock(breaker))) {
    const takenAt = await lockTakenAt(breaker);
    if (takenAt !== undefined && Date.now() - takenAt > LOCK_STALE_MS) {
      await rm(breaker, { force: true });
    }
    return;
  }
  try {
    if ((await lockTakenAt(lock)) === staleTakenAt) await rm(lock, { force: true });
  } finally {
    await rm(breaker, { force: true });
  }
}

/**
 * Runs fn while holding `<file>.lock`, so overlapping Hatchmark processes never read and write
 * the setting at once. Returns undefined without running fn when another process holds the lock
 * and wait is false, or still holds it after about a second.
 */
export async function withStateLock<T>(
  file: string,
  wait: boolean,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  const lock = `${file}.lock`;
  await mkdir(path.dirname(file), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    if (attempt > 20) return undefined;
    if (await takeLock(lock)) break;
    const takenAt = await lockTakenAt(lock);
    if (takenAt === undefined) continue;
    if (Date.now() - takenAt > LOCK_STALE_MS) {
      await breakStaleLock(lock, takenAt);
      continue;
    }
    if (!wait) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

async function projectDisables(root: string): Promise<boolean> {
  try {
    const doc = parseDocument(await readFile(path.join(root, CONFIG_FILE), "utf8"));
    return doc.get("telemetry") === false;
  } catch {
    return false;
  }
}

export interface TelemetryStatus {
  enabled: boolean;
  off: TelemetryOff | null;
  id: string | null;
  file: string | null;
  queued: number;
}

/** Whether this run may send, and the first switch that turned it off, in the order they win. */
export async function telemetryStatus(env: Env, root: string): Promise<TelemetryStatus> {
  const file = stateFile(env);
  const read = await readState(file);
  const state = typeof read === "string" ? undefined : read;
  const on = state?.enabled === true;
  const base = {
    id: on ? (state.id ?? null) : null,
    file: file ?? null,
    queued: on ? (state.queue?.length ?? 0) : 0,
  };
  if (isSet(env.DO_NOT_TRACK)) return { enabled: false, off: "DO_NOT_TRACK", ...base };
  if (isSet(env.HATCHMARK_TELEMETRY_DISABLED)) {
    return { enabled: false, off: "HATCHMARK_TELEMETRY_DISABLED", ...base };
  }
  if (await projectDisables(root)) return { enabled: false, off: "hatchmark.yaml", ...base };
  if (read === "unreadable") return { enabled: false, off: "unreadable setting", ...base };
  if (state?.enabled === false) {
    return { enabled: false, off: "hatchmark telemetry disable", ...base };
  }
  return { enabled: true, off: null, ...base };
}

export function errorCodes(result: unknown): string[] {
  if (typeof result !== "object" || result === null) return [];
  const diagnostics = (result as { diagnostics?: unknown }).diagnostics;
  if (!Array.isArray(diagnostics)) return [];
  const codes = diagnostics
    .filter((d): d is { code: string; severity: string } => typeof d === "object" && d !== null)
    .filter((d) => d.severity === "error" && typeof d.code === "string" && CODE.test(d.code))
    .map((d) => d.code);
  return [...new Set(codes)].slice(0, MAX_CODES);
}

export interface CommandRun {
  command: string | null;
  root: string;
  codes: string[];
  durationMs: number;
}

/**
 * Records a finished command for telemetry as docs/telemetry.md describes, handing at most one
 * batch an hour to io.sendTelemetry. Never throws.
 */
export async function recordCommand(io: CliIO, run: CommandRun): Promise<void> {
  const send = io.sendTelemetry;
  if (send === undefined || run.command === "telemetry") return;
  try {
    const status = await telemetryStatus(io.env, run.root);
    const file = status.file;
    if (file === null) return;
    if (!status.enabled) return;
    const agent = await io.isAgent();
    const batch = await withStateLock(
      file,
      false,
      async (): Promise<TelemetryBatch | undefined> => {
        const state = await readState(file);
        if (state === "unreadable" || (state !== "missing" && !state.enabled)) return undefined;
        const now = Date.now();
        if (state === "missing" || state.id === undefined) {
          await writeState(file, { enabled: true, id: randomUUID(), sent_at: now, queue: [] });
          io.stderr(`${TELEMETRY_NOTICE}\n`);
          return undefined;
        }
        const event: TelemetryEvent = {
          command: run.command,
          codes: run.codes,
          version: VERSION,
          os: process.platform,
          duration_ms: Math.min(MAX_DURATION_MS, Math.max(0, Math.round(run.durationMs))),
          agent,
        };
        const queue = [...(state.queue ?? []), event].slice(-MAX_QUEUE);
        const sentAt = state.sent_at ?? now;
        const due = now - sentAt >= SEND_INTERVAL_MS || now < sentAt;
        await writeState(file, {
          enabled: true,
          id: state.id,
          sent_at: due ? now : sentAt,
          queue: due ? [] : queue,
        });
        return due ? { id: state.id, events: queue } : undefined;
      },
    );
    if (batch !== undefined) send(batch);
  } catch {}
}

/** Posts the batch from a detached child process, so the command never waits for the network. */
export function sendInBackground(batch: TelemetryBatch): void {
  try {
    const sender = fileURLToPath(new URL("./telemetry-send.js", import.meta.url));
    const child = spawn(process.execPath, [sender, TELEMETRY_URL, VERSION], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(batch));
    child.unref();
  } catch {}
}
