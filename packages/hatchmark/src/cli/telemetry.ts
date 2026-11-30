import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

export const TELEMETRY_NOTICE = [
  "Hatchmark collects anonymous usage data: the command, error codes, version, OS, duration and",
  "whether an AI agent ran it, with a random ID, sent at most once an hour. It never sends your",
  "specs, data, SQL, paths or project names. Nothing was sent this time. Turn it off with",
  "`hatchmark telemetry disable`, HATCHMARK_TELEMETRY_DISABLED=1 or DO_NOT_TRACK=1.",
  "Details: hatchmark docs telemetry",
].join("\n");

/** One command's event; docs/telemetry.md publishes the same format. */
export interface TelemetryEvent {
  command: string | null;
  codes: string[];
  version: string;
  os: string;
  duration_ms: number;
  agent: boolean;
}

/** What the CLI posts: the install's random ID and every queued event. */
export interface TelemetryBatch {
  id: string;
  events: TelemetryEvent[];
}

export type TelemetryOff =
  | "DO_NOT_TRACK"
  | "HATCHMARK_TELEMETRY_DISABLED"
  | "hatchmark.yaml"
  | "hatchmark telemetry disable";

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

async function readState(file: string | undefined): Promise<StoredState | undefined> {
  if (file === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof value !== "object" || value === null) return undefined;
    const { enabled, id, sent_at, queue } = value as Record<string, unknown>;
    if (typeof enabled !== "boolean") return undefined;
    return {
      enabled,
      ...(typeof id === "string" && id !== "" ? { id } : {}),
      ...(typeof sent_at === "number" && Number.isFinite(sent_at) ? { sent_at } : {}),
      ...(Array.isArray(queue) ? { queue: queue as TelemetryEvent[] } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function writeState(file: string, state: StoredState): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(temp, file);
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
  sentAt: number | null;
}

/** Whether this run may send, and the first switch that turned it off, in the order they win. */
export async function telemetryStatus(env: Env, root: string): Promise<TelemetryStatus> {
  const file = stateFile(env);
  const state = await readState(file);
  const on = state?.enabled === true;
  const base = {
    id: on ? (state.id ?? null) : null,
    file: file ?? null,
    queued: on ? (state.queue?.length ?? 0) : 0,
    sentAt: on ? (state.sent_at ?? null) : null,
  };
  if (isSet(env.DO_NOT_TRACK)) return { enabled: false, off: "DO_NOT_TRACK", ...base };
  if (isSet(env.HATCHMARK_TELEMETRY_DISABLED)) {
    return { enabled: false, off: "HATCHMARK_TELEMETRY_DISABLED", ...base };
  }
  if (await projectDisables(root)) return { enabled: false, off: "hatchmark.yaml", ...base };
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
    .filter((d) => d.severity === "error" && typeof d.code === "string" && /^HM\d{4}$/.test(d.code))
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
 * Queues one event for a finished command and, at most once per SEND_INTERVAL_MS, hands the
 * whole queue to io.sendTelemetry, unless a switch turned telemetry off. The first run that may
 * send shows the notice and queues nothing. Never throws.
 */
export async function recordCommand(io: CliIO, run: CommandRun): Promise<void> {
  const send = io.sendTelemetry;
  if (send === undefined || run.command === "telemetry") return;
  try {
    const status = await telemetryStatus(io.env, run.root);
    if (!status.enabled || status.file === null) return;
    const now = Date.now();
    if (status.id === null) {
      await writeState(status.file, { enabled: true, id: randomUUID(), sent_at: now, queue: [] });
      io.stderr(`${TELEMETRY_NOTICE}\n`);
      return;
    }
    const state = await readState(status.file);
    const event: TelemetryEvent = {
      command: run.command,
      codes: run.codes,
      version: VERSION,
      os: process.platform,
      duration_ms: Math.max(0, Math.round(run.durationMs)),
      agent: await io.isAgent(),
    };
    const queue = [...(state?.queue ?? []), event].slice(-MAX_QUEUE);
    const sentAt = status.sentAt ?? now;
    const due = now - sentAt >= SEND_INTERVAL_MS || now < sentAt;
    if (!due) {
      await writeState(status.file, { enabled: true, id: status.id, sent_at: sentAt, queue });
      return;
    }
    await writeState(status.file, { enabled: true, id: status.id, sent_at: now, queue: [] });
    send({ id: status.id, events: queue });
  } catch {}
}

/**
 * Hands the batch to a detached child process that posts it once with a short timeout, so the
 * command exits at once whether or not the network answers.
 */
export function sendInBackground(batch: TelemetryBatch): void {
  try {
    const sender = fileURLToPath(new URL("./telemetry-send.js", import.meta.url));
    const child = spawn(process.execPath, [sender, TELEMETRY_URL, JSON.stringify(batch)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
