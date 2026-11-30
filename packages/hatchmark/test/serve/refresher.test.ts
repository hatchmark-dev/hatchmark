import { describe, expect, it } from "vitest";
import {
  type BuildOutcome,
  type Clock,
  createRefresher,
  defaultTimeout,
  graceFor,
  HISTORY,
  type RunRecord,
  type ServeState,
} from "../../src/serve/refresher.js";
import { intervalOf, type Schedule } from "../../src/serve/schedule.js";

const MIN = 60_000;
const START = Date.parse("2026-11-30T00:00:00Z");

function fakeClock() {
  let now = START;
  const timers: { at: number; done(): void }[] = [];
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const clock: Clock = {
    now: () => new Date(now),
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const timer = {
          at: now + Math.max(0, ms),
          done: () => {
            timers.splice(timers.indexOf(timer), 1);
            resolve();
          },
        };
        timers.push(timer);
        signal.addEventListener("abort", () => timers.includes(timer) && timer.done());
      }),
  };
  return {
    clock,
    flush,
    async advance(ms: number) {
      const target = now + ms;
      await flush();
      for (;;) {
        const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        now = due.at;
        due.done();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

interface Pending {
  resolve(outcome: BuildOutcome): void;
  signal: AbortSignal;
  at: number;
}

function setup(schedule: Schedule, timeoutMs = 10 * MIN, initial?: ServeState) {
  const time = fakeClock();
  const builds: Pending[] = [];
  const settled: { state: ServeState; run: RunRecord; previous: string | undefined }[] = [];
  const errors: unknown[] = [];
  let settleError: Error | undefined;
  let n = 0;
  const refresher = createRefresher({
    schedule,
    timeout: () => timeoutMs,
    failed: (error) => errors.push(error),
    clock: time.clock,
    ...(initial ? { initial } : {}),
    build: (signal) =>
      new Promise((resolve) => {
        builds.push({ resolve, signal, at: time.clock.now().getTime() });
        signal.addEventListener("abort", () =>
          resolve({ ok: false, diagnostics: [], message: "stopped" }),
        );
      }),
    settle: async (state, run, previous) => {
      settled.push({ state, run, previous });
      if (settleError) throw settleError;
    },
  });
  const ok = () =>
    builds.at(-1)?.resolve({ ok: true, dir: `/state/builds/${++n}`, diagnostics: [] });
  const fail = () =>
    builds.at(-1)?.resolve({
      ok: false,
      diagnostics: [
        {
          code: "HM2041",
          severity: "error",
          message: "cannot connect to the database",
          docs: "hatchmark explain HM2041",
        },
      ],
    });
  const breakSettle = (error: Error) => {
    settleError = error;
  };
  return { time, builds, settled, errors, breakSettle, refresher, ok, fail };
}

const hourly: Schedule = { kind: "every", ms: 60 * MIN, text: "1h" };

describe("the refresher", () => {
  it("builds at once, then on schedule counted from each start", async () => {
    const s = setup(hourly);
    const running = s.refresher.run();
    await s.time.flush();
    expect(s.builds).toHaveLength(1);
    await s.time.advance(2 * MIN);
    s.ok();
    await s.time.flush();
    expect(s.refresher.state().current).toBe("/state/builds/1");
    expect(s.refresher.nextRunAt()?.getTime()).toBe(START + 60 * MIN);
    await s.time.advance(57 * MIN);
    expect(s.builds).toHaveLength(1);
    await s.time.advance(1 * MIN);
    expect(s.builds).toHaveLength(2);
    expect(s.builds[1]?.at).toBe(START + 60 * MIN);
    s.refresher.stop();
    await running;
  });

  it("never overlaps builds: an overrun is followed by the next build at once", async () => {
    const s = setup(hourly, 3 * 60 * MIN);
    const running = s.refresher.run();
    await s.time.advance(90 * MIN);
    expect(s.builds).toHaveLength(1);
    s.ok();
    await s.time.flush();
    expect(s.builds).toHaveLength(2);
    expect(s.builds[1]?.at).toBe(START + 90 * MIN);
    s.refresher.stop();
    await running;
  });

  it("keeps the last good build when a build fails, and records why", async () => {
    const s = setup(hourly);
    const running = s.refresher.run();
    await s.time.flush();
    s.ok();
    await s.time.advance(60 * MIN);
    s.fail();
    await s.time.flush();
    const state = s.refresher.state();
    expect(state.current).toBe("/state/builds/1");
    expect(state.updated_at).toBe(new Date(START).toISOString());
    expect(state.runs.map((r) => r.ok)).toEqual([false, true]);
    expect(state.last_failure).toMatchObject({ codes: ["HM2041"], error_count: 1 });
    expect(state.last_failure?.diagnostics[0]?.message).toContain("database");
    expect(s.settled.at(-1)?.previous).toBeUndefined();
    s.refresher.stop();
    await running;
  });

  it("stops a build that passes the timeout and counts it as failed", async () => {
    const s = setup(hourly, 5 * MIN);
    const running = s.refresher.run();
    await s.time.flush();
    s.ok();
    await s.time.advance(60 * MIN);
    expect(s.builds).toHaveLength(2);
    await s.time.advance(5 * MIN);
    expect(s.builds[1]?.signal.aborted).toBe(true);
    const run = s.refresher.state().runs[0];
    expect(run).toMatchObject({ ok: false, timed_out: true, error_count: 1, duration_ms: 5 * MIN });
    expect(s.refresher.state().last_failure?.message).toContain("5 minute timeout");
    expect(s.refresher.state().current).toBe("/state/builds/1");
    s.refresher.stop();
    await running;
  });

  it("hands settle the previous build when a new one replaces it", async () => {
    const s = setup(hourly);
    const running = s.refresher.run();
    await s.time.flush();
    s.ok();
    await s.time.advance(60 * MIN);
    s.ok();
    await s.time.flush();
    expect(s.settled.map((x) => x.previous)).toEqual([undefined, "/state/builds/1"]);
    s.refresher.stop();
    await running;
  });

  it("keeps the newest runs only", async () => {
    const s = setup({ kind: "every", ms: MIN, text: "1m" });
    const running = s.refresher.run();
    for (let i = 0; i < HISTORY + 5; i++) {
      await s.time.flush();
      if (i % 2) s.ok();
      else s.fail();
      await s.time.advance(MIN);
    }
    expect(s.refresher.state().runs).toHaveLength(HISTORY);
    s.refresher.stop();
    await running;
  });

  it("starts from a saved state and serves it until the first build finishes", async () => {
    const initial: ServeState = {
      current: "/state/builds/old",
      updated_at: "2026-11-29T23:00:00.000Z",
      runs: [],
    };
    const s = setup(hourly, 10 * MIN, initial);
    const running = s.refresher.run();
    await s.time.flush();
    expect(s.refresher.running()).toBe(true);
    expect(s.refresher.state().current).toBe("/state/builds/old");
    s.fail();
    await s.time.flush();
    expect(s.refresher.state().current).toBe("/state/builds/old");
    s.refresher.stop();
    await running;
  });

  it("calls the data late only after the next run's start, timeout and grace pass without a success", async () => {
    const s = setup(hourly, 10 * MIN);
    const late = () => s.refresher.staleAt()?.getTime();
    expect(late()).toBeUndefined();
    const running = s.refresher.run();
    await s.time.flush();
    expect(late()).toBe(START + 10 * MIN + 15 * MIN);
    s.ok();
    await s.time.flush();
    expect(late()).toBe(START + 60 * MIN + 10 * MIN + 15 * MIN);
    await s.time.advance(60 * MIN);
    expect(s.refresher.running()).toBe(true);
    expect(late()).toBe(START + 85 * MIN);
    await s.time.advance(2 * MIN);
    s.fail();
    await s.time.flush();
    expect(late()).toBe(START + 85 * MIN);
    await s.time.advance(58 * MIN);
    expect(late()).toBe(START + 85 * MIN);
    s.ok();
    await s.time.flush();
    expect(late()).toBe(START + 180 * MIN + 25 * MIN);
    s.refresher.stop();
    await running;
  });

  it("keeps the late time of the first failed run through later failures", async () => {
    const s = setup(hourly, 10 * MIN);
    const running = s.refresher.run();
    await s.time.flush();
    s.ok();
    for (let i = 0; i < 3; i++) {
      await s.time.advance(60 * MIN);
      s.fail();
      await s.time.flush();
    }
    expect(s.refresher.staleAt()?.getTime()).toBe(START + 85 * MIN);
    s.refresher.stop();
    await running;
  });

  it("keeps the first failed run's late time after it leaves the run history", async () => {
    const s = setup({ kind: "every", ms: MIN, text: "1m" }, 30 * MIN);
    const running = s.refresher.run();
    await s.time.flush();
    s.ok();
    for (let i = 0; i < 61; i++) {
      await s.time.advance(MIN);
      s.fail();
      await s.time.flush();
    }
    expect(s.refresher.state().runs.every((r) => !r.ok)).toBe(true);
    expect(s.refresher.staleAt()?.getTime()).toBe(START + MIN + 30 * MIN + 15 * MIN);
    expect(s.refresher.state().outage?.started_at).toBe(new Date(START + MIN).toISOString());
    await s.time.advance(MIN);
    s.ok();
    await s.time.flush();
    expect(s.refresher.state().outage).toBeUndefined();
    s.refresher.stop();
    await running;
  });

  it("keeps the late notice across runs until it is cleared", async () => {
    const s = setup(hourly);
    const running = s.refresher.run();
    await s.time.flush();
    s.refresher.markLate(true);
    s.fail();
    await s.time.flush();
    expect(s.refresher.state().late_notified).toBe(true);
    await s.time.advance(60 * MIN);
    s.ok();
    await s.time.flush();
    expect(s.refresher.state().late_notified).toBe(true);
    expect(s.refresher.markLate(false).late_notified).toBeUndefined();
    s.refresher.stop();
    await running;
  });

  it("starts the late clock of an overrun's follow-up when it actually starts", async () => {
    const s = setup(hourly, 3 * 60 * MIN);
    const running = s.refresher.run();
    await s.time.advance(90 * MIN);
    s.ok();
    await s.time.flush();
    expect(s.refresher.staleAt()?.getTime()).toBe(START + 90 * MIN + 180 * MIN + 15 * MIN);
    s.refresher.stop();
    await running;
  });

  it("carries on when settle throws", async () => {
    const s = setup(hourly);
    s.breakSettle(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    const running = s.refresher.run();
    await s.time.flush();
    s.ok();
    await s.time.advance(60 * MIN);
    expect(s.errors).toHaveLength(1);
    expect(s.builds).toHaveLength(2);
    expect(s.refresher.nextRunAt()).toBeUndefined();
    s.refresher.stop();
    await running;
  });

  it("stops while waiting, and while building", async () => {
    const s = setup(hourly);
    const running = s.refresher.run();
    await s.time.flush();
    s.ok();
    await s.time.flush();
    s.refresher.stop();
    await running;
    const t = setup(hourly);
    const building = t.refresher.run();
    await t.time.flush();
    t.refresher.stop();
    await building;
    expect(t.builds[0]?.signal.aborted).toBe(true);
  });

  it("gives a grace of 10% of the interval, at least 15 minutes", () => {
    expect(graceFor(hourly)).toBe(15 * MIN);
    expect(graceFor({ kind: "every", ms: 5 * MIN, text: "5m" })).toBe(15 * MIN);
    const daily = (times: string[]): Schedule => ({
      kind: "daily",
      timeZone: "UTC",
      times: times.map((t) => ({
        hour: Number(t.slice(0, 2)),
        minute: Number(t.slice(3)),
        text: t,
      })),
    });
    expect(intervalOf(daily(["06:00"]))).toBe(24 * 60 * MIN);
    expect(graceFor(daily(["06:00"]))).toBe(144 * MIN);
    expect(intervalOf(daily(["18:00", "06:00", "07:30"]))).toBe(90 * MIN);
  });

  it("times builds out at twice the slowest good run, at least the interval up to an hour", () => {
    const run = (ok: boolean, minutes: number) => ({ ok, duration_ms: minutes * MIN }) as RunRecord;
    expect(defaultTimeout(hourly, [])).toBe(60 * MIN);
    expect(defaultTimeout(hourly, [run(false, 59)])).toBe(60 * MIN);
    const fiveMinutes: Schedule = { kind: "every", ms: 5 * MIN, text: "5m" };
    expect(defaultTimeout(fiveMinutes, [run(true, 1)])).toBe(5 * MIN);
    expect(defaultTimeout(fiveMinutes, [run(true, 1), run(true, 12), run(false, 40)])).toBe(
      24 * MIN,
    );
    expect(defaultTimeout(hourly, [run(true, 50)])).toBe(100 * MIN);
    expect(defaultTimeout({ kind: "every", ms: 86_400_000, text: "1d" }, [run(true, 1)])).toBe(
      60 * MIN,
    );
  });
});
