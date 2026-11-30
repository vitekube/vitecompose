import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import {
  aggregateProfiles,
  createTestProfiler,
  formatProfileSummary,
  formatTestProfileBreakdown,
  getActiveProfiler,
  isProfileEnabled,
  registerActiveProfiler,
  runWithProfiler,
  unregisterActiveProfiler,
  type ProfiledTestEntry,
  type TestProfile,
} from "./profile.ts";
import { waitFor, WaitTimeoutError } from "./wait.ts";

describe("isProfileEnabled", () => {
  it("defaults to false and honors VITECOMPOSE_PROFILE and reporter option", () => {
    expect(isProfileEnabled(undefined, {})).toBe(false);
    expect(isProfileEnabled(false, {})).toBe(false);
    expect(isProfileEnabled(true, {})).toBe(true);
    expect(isProfileEnabled(undefined, { VITECOMPOSE_PROFILE: "1" })).toBe(true);
    expect(isProfileEnabled(false, { VITECOMPOSE_PROFILE: "1" })).toBe(true);
    expect(isProfileEnabled(true, { VITECOMPOSE_PROFILE: "0" })).toBe(false);
    expect(isProfileEnabled(undefined, { VITECOMPOSE_PROFILE: "0" })).toBe(false);
  });
});

describe("createTestProfiler", () => {
  it("tracks setup, body, and teardown phases separately using the provided clock", () => {
    let clock = 100;
    const profiler = createTestProfiler(() => clock);

    expect(profiler.phase).toBe("setup");
    clock += 1_200;
    profiler.recordWait('service "api" to become healthy', 900);

    profiler.startBody();
    expect(profiler.phase).toBe("body");
    clock += 4_500;
    profiler.recordOperation("exec", 300);
    profiler.recordOperation("exec", 450);
    profiler.recordOperation("lifecycle", 1_100);
    profiler.recordOperation("logs", 60);
    profiler.recordWait("worker ready", 2_200);

    profiler.endBody();
    expect(profiler.phase).toBe("teardown");
    clock += 350;
    profiler.recordOperation("exec", 150);

    profiler.finish();
    // Subsequent phase calls after finish are no-ops.
    clock += 5_000;
    profiler.finish();

    const report = profiler.toReport();
    expect(report.phases).toEqual({
      setupMs: 1_200,
      bodyMs: 4_500,
      teardownMs: 350,
    });
    expect(report.operations).toEqual({
      waitFor: { count: 2, durationMs: 3_100 },
      exec: { count: 3, durationMs: 900 },
      lifecycle: { count: 1, durationMs: 1_100 },
      logs: { count: 1, durationMs: 60 },
    });
    expect(report.waits).toEqual([
      { describe: 'service "api" to become healthy', durationMs: 900, phase: "setup" },
      { describe: "worker ready", durationMs: 2_200, phase: "body" },
    ]);

    // Returned report is an isolated snapshot.
    report.phases.setupMs = 999_999;
    expect(profiler.toReport().phases.setupMs).toBe(1_200);
  });

  it("handles setup failure transitioning straight to teardown with zero body time", () => {
    let clock = 0;
    const profiler = createTestProfiler(() => clock);
    clock += 800;
    profiler.startTeardown();
    clock += 200;
    profiler.finish();

    expect(profiler.toReport().phases).toEqual({
      setupMs: 800,
      bodyMs: 0,
      teardownMs: 200,
    });
  });

  it("retains the slowest waits when more than 100 waits are recorded", () => {
    const profiler = createTestProfiler(() => 0);
    for (let i = 1; i <= 120; i += 1) {
      profiler.recordWait(`wait-${i}`, i * 10);
    }
    const report = profiler.toReport();
    expect(report.operations.waitFor).toEqual({
      count: 120,
      durationMs: ((120 * 121) / 2) * 10,
    });
    expect(report.waits).toHaveLength(100);
    const durations = report.waits.map((entry) => entry.durationMs);
    expect(Math.min(...durations)).toBe(210);
    expect(Math.max(...durations)).toBe(1_200);
  });
});

describe("waitFor profiling integration", () => {
  it("records successful and timed-out waits with their descriptions and isolates concurrent contexts", async () => {
    expect(getActiveProfiler()).toBeUndefined();

    const profilerA = createTestProfiler();
    const profilerB = createTestProfiler();
    profilerA.startBody();
    profilerB.startBody();

    await Promise.all([
      runWithProfiler(profilerA, async () => {
        let ticks = 0;
        await waitFor(
          async () => {
            ticks += 1;
            await delay(10);
            return ticks;
          },
          (n) => n >= 2,
          { timeoutMs: 2_000, intervalMs: 10, describe: "job A completes" }
        );
      }),
      runWithProfiler(profilerB, async () => {
        await expect(
          waitFor(
            async () => false,
            (ok) => ok,
            { timeoutMs: 30, intervalMs: 10, describe: "job B times out" }
          )
        ).rejects.toBeInstanceOf(WaitTimeoutError);
      }),
    ]);

    const reportA = profilerA.toReport();
    const reportB = profilerB.toReport();

    expect(reportA.waits).toHaveLength(1);
    expect(reportA.waits[0]!.describe).toBe("job A completes");
    expect(reportA.waits[0]!.phase).toBe("body");
    expect(reportA.waits[0]!.durationMs).toBeGreaterThan(0);
    expect(reportA.operations.waitFor?.count).toBe(1);

    expect(reportB.waits).toHaveLength(1);
    expect(reportB.waits[0]!.describe).toBe("job B times out");
    expect(reportB.waits[0]!.durationMs).toBeGreaterThan(0);
    expect(reportB.operations.waitFor?.count).toBe(1);
  });

  it("falls back to the sole registered active profiler outside AsyncLocalStorage", async () => {
    const profiler = createTestProfiler();
    registerActiveProfiler(profiler);
    try {
      await waitFor(
        async () => true,
        (ok) => ok,
        { timeoutMs: 500, intervalMs: 10, describe: "fixture setup wait" }
      );
    } finally {
      unregisterActiveProfiler(profiler);
    }

    const report = profiler.toReport();
    expect(report.waits).toHaveLength(1);
    expect(report.waits[0]!.describe).toBe("fixture setup wait");
    expect(report.waits[0]!.phase).toBe("setup");
  });
});

describe("formatting and aggregation", () => {
  it("formats compact per-test breakdowns ordered slowest operation first", () => {
    const profile: TestProfile = {
      phases: { setupMs: 1_200, bodyMs: 10_900, teardownMs: 320 },
      operations: {
        exec: { count: 11, durationMs: 1_900 },
        waitFor: { count: 1, durationMs: 6_800 },
        logs: { count: 2, durationMs: 45 },
      },
      waits: [],
    };

    expect(formatTestProfileBreakdown(profile)).toBe(
      "(setup 1.2s · body 10.9s · teardown 320ms · waitFor 6.8s · exec 1.9s [11x] · logs 45ms [2x])"
    );

    const empty: TestProfile = {
      phases: { setupMs: 0, bodyMs: 0, teardownMs: 0 },
      operations: {},
      waits: [],
    };
    expect(formatTestProfileBreakdown(empty)).toBe("");
  });

  it("aggregates multiple worker test profiles and formats the slowest steps summary", () => {
    const entries: ProfiledTestEntry[] = [
      {
        name: "a.test.ts > fast test",
        durationMs: 450,
        profile: {
          phases: { setupMs: 50, bodyMs: 380, teardownMs: 20 },
          operations: {
            exec: { count: 2, durationMs: 200 },
            inspect: { count: 1, durationMs: 12 },
          },
          waits: [],
        },
      },
      {
        name: "b.test.ts > slow restart test",
        durationMs: 12_400,
        profile: {
          phases: { setupMs: 1_200, bodyMs: 10_900, teardownMs: 300 },
          operations: {
            waitFor: { count: 2, durationMs: 6_800 },
            exec: { count: 11, durationMs: 1_900 },
            lifecycle: { count: 2, durationMs: 2_400 },
          },
          waits: [
            { describe: 'service "web" to become healthy', durationMs: 4_200, phase: "body" },
            { describe: "HTTP ready at http://127.0.0.1:8080/", durationMs: 2_600, phase: "setup" },
          ],
        },
      },
    ];

    const summary = aggregateProfiles(entries);
    expect(summary.testCount).toBe(2);
    expect(summary.phases).toEqual({ setupMs: 1_250, bodyMs: 11_280, teardownMs: 320 });
    expect(summary.operations).toEqual({
      waitFor: { count: 2, durationMs: 6_800 },
      exec: { count: 13, durationMs: 2_100 },
      lifecycle: { count: 2, durationMs: 2_400 },
      inspect: { count: 1, durationMs: 12 },
    });
    expect(summary.slowestTests.map((t) => t.name)).toEqual(["b.test.ts > slow restart test", "a.test.ts > fast test"]);
    expect(summary.slowestWaits.map((w) => w.describe)).toEqual([
      'service "web" to become healthy',
      "HTTP ready at http://127.0.0.1:8080/",
    ]);

    const lines = formatProfileSummary(summary, { maxSlowestTests: 2, maxSlowestWaits: 2, color: false });
    expect(lines).toEqual([
      "Profile Summary (2 tests)",
      "  Phases      setup 1.3s · body 11.3s · teardown 320ms",
      "  Operations  waitFor 6.8s [2x] · lifecycle 2.4s [2x] · exec 2.1s [13x] · inspect 12ms",
      "  Slowest tests",
      "     12.4s  b.test.ts > slow restart test  (setup 1.2s · body 10.9s · teardown 300ms · waitFor 6.8s [2x] · lifecycle 2.4s [2x] · exec 1.9s [11x])",
      "     450ms  a.test.ts > fast test  (setup 50ms · body 380ms · teardown 20ms · exec 200ms [2x] · inspect 12ms)",
      "  Slowest waits",
      '      4.2s  service "web" to become healthy  [b.test.ts > slow restart test (body)]',
      "      2.6s  HTTP ready at http://127.0.0.1:8080/  [b.test.ts > slow restart test (setup)]",
    ]);

    expect(formatProfileSummary(aggregateProfiles([]))).toEqual([]);
  });
});
