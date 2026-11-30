import type { TelemetryBatch } from "./telemetry.js";

export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  stdoutIsTTY: boolean;
  isAgent(): Promise<boolean>;
  sendTelemetry?(batch: TelemetryBatch): void;
  stdinIsTTY?: boolean;
  /** Reads stdin to its end. */
  readStdin?(): Promise<string>;
  /** Prints the prompt and reads one line from the terminal; undefined once input has ended. */
  readLine?(prompt: string): Promise<string | undefined>;
  fetch?: typeof fetch;
  /** Absolute path of this CLI's bin.js when it runs from a source checkout rather than an installed package. */
  localCli?: string;
}

export const EXIT = {
  ok: 0,
  check: 1,
  usage: 2,
  environment: 3,
  internal: 4,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export type OutputMode = "json" | "human";

export interface CommandContext {
  io: CliIO;
  root: string;
  mode: OutputMode;
  color: boolean;
  quiet: boolean;
}

export interface CommandResult {
  exitCode: ExitCode;
  json: unknown;
  human: string;
}

export interface PrintedResult {
  exitCode: ExitCode;
  printed: true;
}
