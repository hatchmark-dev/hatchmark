import type { Diagnostic } from "../diagnostics/index.js";
import { intervalOf, nextAfter, type Schedule } from "./schedule.js";

export interface BuildOutcome {
  ok: boolean;
  /** The directory the build wrote, for a successful build. */
  dir?: string;
  /** The generation id the build's pages carry, for a successful build. */
  build?: string;
  diagnostics: Diagnostic[];
  cache?: { hits: number; misses: number };
  /** Why the build could not report diagnostics, such as a crash. */
  message?: string;
}

export interface RunRecord {
  started_at: string;
  finished_at: string;
  duration_ms: number;
  timeout_ms: number;
  ok: boolean;
  timed_out: boolean;
  error_count: number;
  warning_count: number;
  codes: string[];
  cache?: { hits: number; misses: number };
}

export interface FailureRecord extends RunRecord {
  diagnostics: Diagnostic[];
  message?: string;
}

export interface Outage {
  /** The first run since the last good build, whose window decides when the data turns late. */
  started_at: string;
  timeout_ms: number;
}

export interface ServeState {
  /** The directory of the last good build, served to viewers. */
  current?: string;
  build?: string;
  updated_at?: string;
  runs: RunRecord[];
  last_failure?: FailureRecord;
  outage?: Outage;
  late_notified?: boolean;
}

export interface Clock {
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const HISTORY = 20;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function graceFor(schedule: Schedule): number {
  return Math.max(15 * MINUTE, Math.round(intervalOf(schedule) / 10));
}

export function defaultTimeout(schedule: Schedule, runs: readonly RunRecord[]): number {
  const durations = runs.filter((r) => r.ok).map((r) => r.duration_ms);
  if (durations.length === 0) return HOUR;
  return Math.max(Math.min(intervalOf(schedule), HOUR), 2 * Math.max(...durations));
}

export interface Refresher {
  /** Runs until stop() is called. */
  run(): Promise<void>;
  stop(): void;
  state(): ServeState;
  nextRunAt(): Date | undefined;
  running(): boolean;
  timeoutMs(): number;
  staleAt(): Date | undefined;
  markLate(notified: boolean): ServeState;
}

export function createRefresher(options: {
  schedule: Schedule;
  timeout(runs: readonly RunRecord[]): number;
  clock: Clock;
  build(signal: AbortSignal): Promise<BuildOutcome>;
  /** Called after each run with the state it produced, before the next one is scheduled. */
  settle(state: ServeState, run: RunRecord, previous: string | undefined): Promise<void>;
  /** Called when settle throws; the schedule carries on. */
  failed(error: unknown): void;
  initial?: ServeState;
}): Refresher {
  const { schedule, clock } = options;
  const grace = graceFor(schedule);
  const stopping = new AbortController();
  let state: ServeState = options.initial ?? { runs: [] };
  let next: Date | undefined;
  let active: { at: Date; timeoutMs: number } | undefined;

  const once = async (): Promise<void> => {
    const started = clock.now();
    const timeoutMs = options.timeout(state.runs);
    active = { at: started, timeoutMs };
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    stopping.signal.addEventListener("abort", stop);
    let timedOut = false;
    const timer = new AbortController();
    void clock.sleep(timeoutMs, timer.signal).then(() => {
      if (timer.signal.aborted) return;
      timedOut = true;
      attempt.abort();
    });
    let outcome: BuildOutcome;
    try {
      outcome = await options.build(attempt.signal);
    } catch (error) {
      outcome = {
        ok: false,
        diagnostics: [],
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      timer.abort();
      stopping.signal.removeEventListener("abort", stop);
    }
    if (timedOut) {
      outcome = {
        ...outcome,
        ok: false,
        message: `the build took longer than the ${Math.round(timeoutMs / MINUTE)} minute timeout and was stopped`,
      };
    }
    const finished = clock.now();
    const dir = outcome.ok ? outcome.dir : undefined;
    const errors = outcome.diagnostics.filter((d) => d.severity === "error");
    const record: RunRecord = {
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
      duration_ms: finished.getTime() - started.getTime(),
      timeout_ms: timeoutMs,
      ok: dir !== undefined,
      timed_out: timedOut,
      error_count: errors.length + (outcome.ok || errors.length > 0 ? 0 : 1),
      warning_count: outcome.diagnostics.length - errors.length,
      codes: [...new Set(outcome.diagnostics.map((d) => d.code))].sort(),
      ...(outcome.cache ? { cache: outcome.cache } : {}),
    };
    const previous = state.current;
    const runs = [record, ...state.runs].slice(0, HISTORY);
    if (dir !== undefined) {
      const { build: _, outage: __, ...rest } = state;
      state = {
        ...rest,
        current: dir,
        ...(outcome.build !== undefined ? { build: outcome.build } : {}),
        updated_at: record.started_at,
        runs,
      };
    } else {
      state = {
        ...state,
        runs,
        outage: state.outage ?? { started_at: record.started_at, timeout_ms: timeoutMs },
        last_failure: {
          ...record,
          diagnostics: outcome.diagnostics,
          ...(outcome.message !== undefined ? { message: outcome.message } : {}),
        },
      };
    }
    active = undefined;
    try {
      await options.settle(state, record, record.ok ? previous : undefined);
    } catch (error) {
      options.failed(error);
    }
  };

  return {
    async run() {
      while (!stopping.signal.aborted) {
        const started = clock.now();
        next = undefined;
        try {
          await once();
        } finally {
          active = undefined;
        }
        if (stopping.signal.aborted) break;
        const due = nextAfter(schedule, started);
        next = due.getTime() > clock.now().getTime() ? due : clock.now();
        const wait = next.getTime() - clock.now().getTime();
        if (wait > 0) await clock.sleep(wait, stopping.signal);
      }
      next = undefined;
    },
    stop: () => stopping.abort(),
    state: () => state,
    nextRunAt: () => next,
    running: () => active !== undefined,
    timeoutMs: () => active?.timeoutMs ?? options.timeout(state.runs),
    markLate(notified) {
      const { late_notified: _, ...rest } = state;
      state = notified ? { ...rest, late_notified: true } : rest;
      return state;
    },
    staleAt() {
      const outage = state.outage;
      if (outage !== undefined) {
        return new Date(Date.parse(outage.started_at) + outage.timeout_ms + grace);
      }
      if (active !== undefined) return new Date(active.at.getTime() + active.timeoutMs + grace);
      const last = state.runs[0];
      const start =
        last !== undefined
          ? Math.max(
              nextAfter(schedule, new Date(last.started_at)).getTime(),
              Date.parse(last.finished_at),
            )
          : state.updated_at !== undefined
            ? nextAfter(schedule, new Date(state.updated_at)).getTime()
            : undefined;
      if (start === undefined) return undefined;
      return new Date(start + options.timeout(state.runs) + grace);
    },
  };
}
