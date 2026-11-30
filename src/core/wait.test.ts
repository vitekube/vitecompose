import { afterEach, describe, expect, it, vi } from "vitest";

import { createDelaySchedule, waitFor, WaitTimeoutError } from "./wait.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("createDelaySchedule", () => {
  it("returns a constant delay for numeric intervals", () => {
    const next = createDelaySchedule(250);
    expect([next(), next(), next(), next()]).toEqual([250, 250, 250, 250]);
  });

  it("grows exponentially from initial to max using the default factor of 2", () => {
    const next = createDelaySchedule({ initial: 100, max: 500 });
    expect([next(), next(), next(), next(), next()]).toEqual([100, 200, 400, 500, 500]);
  });

  it("supports custom growth factors including factor 1", () => {
    const gentle = createDelaySchedule({ initial: 50, max: 200, factor: 1.5 });
    expect([gentle(), gentle(), gentle(), gentle(), gentle(), gentle()]).toEqual([50, 75, 112.5, 168.75, 200, 200]);

    const flat = createDelaySchedule({ initial: 75, max: 500, factor: 1 });
    expect([flat(), flat(), flat()]).toEqual([75, 75, 75]);
  });

  it("rejects invalid interval configurations with RangeError", () => {
    expect(() => createDelaySchedule(0)).toThrow(RangeError);
    expect(() => createDelaySchedule(-10)).toThrow(RangeError);
    expect(() => createDelaySchedule(Number.NaN)).toThrow(RangeError);
    expect(() => createDelaySchedule({ initial: 0, max: 100 })).toThrow(RangeError);
    expect(() => createDelaySchedule({ initial: 200, max: 100 })).toThrow(RangeError);
    expect(() => createDelaySchedule({ initial: 100, max: 500, factor: 0.5 })).toThrow(RangeError);
    expect(() => createDelaySchedule({ initial: 100, max: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });
});

describe("waitFor", () => {
  it("polls until the predicate matches", async () => {
    let count = 0;
    const result = await waitFor(
      async () => ++count,
      (value) => value >= 3,
      { timeoutMs: 2_000, intervalMs: 10, describe: "counter >= 3" }
    );
    expect(result).toBe(3);
  });

  it("follows the adaptive backoff schedule and keeps numeric intervals fixed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const backoffTimes: number[] = [];
    const backoffPromise = waitFor(
      async () => {
        backoffTimes.push(Date.now() - 10_000);
        return backoffTimes.length;
      },
      (count) => count >= 6,
      { timeoutMs: 5_000, intervalMs: { initial: 100, max: 500, factor: 2 }, describe: "backoff" }
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await backoffPromise).toBe(6);
    expect(backoffTimes).toEqual([0, 100, 300, 700, 1_200, 1_700]);

    vi.setSystemTime(20_000);
    const fixedTimes: number[] = [];
    const fixedPromise = waitFor(
      async () => {
        fixedTimes.push(Date.now() - 20_000);
        return fixedTimes.length;
      },
      (count) => count >= 4,
      { timeoutMs: 5_000, intervalMs: 250, describe: "fixed" }
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await fixedPromise).toBe(4);
    expect(fixedTimes).toEqual([0, 250, 500, 750]);
  });

  it("shortens the final sleep to the deadline and succeeds if the condition turns true just before it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    const checkTimes: number[] = [];
    const promise = waitFor(
      async () => {
        const elapsed = Date.now() - 1_000;
        checkTimes.push(elapsed);
        return elapsed >= 230 ? "ready" : "pending";
      },
      (state) => state === "ready",
      { timeoutMs: 250, intervalMs: 500, describe: "late readiness" }
    );

    await vi.advanceTimersByTimeAsync(250);
    expect(await promise).toBe("ready");
    expect(checkTimes).toEqual([0, 250]);
  });

  it("runs a final check at the deadline before throwing WaitTimeoutError with summarized last state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000);

    const checkTimes: number[] = [];
    const promise = waitFor(
      async () => {
        const elapsed = Date.now() - 5_000;
        checkTimes.push(elapsed);
        return { phase: `attempt-${checkTimes.length}`, elapsed, secret: "nope" };
      },
      () => false,
      {
        timeoutMs: 350,
        intervalMs: { initial: 100, max: 500 },
        describe: "ready",
        summarize: (value) => ({ phase: value.phase, elapsed: value.elapsed }),
      }
    );
    const assertion = expect(promise).rejects.toMatchObject({
      name: "WaitTimeoutError",
      lastState: { phase: "attempt-4", elapsed: 350 },
    });

    await vi.advanceTimersByTimeAsync(350);
    await assertion;
    // Checks at 0, +100 (=100), +200 (=300), shortened final sleep +50 (=350).
    expect(checkTimes).toEqual([0, 100, 300, 350]);
  });

  it("throws WaitTimeoutError immediately after one check when timeoutMs is 0", async () => {
    let calls = 0;
    await expect(
      waitFor(
        async () => {
          calls += 1;
          return { ready: false };
        },
        (v) => v.ready,
        { timeoutMs: 0, intervalMs: 100, describe: "instant", summarize: (v) => v }
      )
    ).rejects.toThrow(WaitTimeoutError);
    expect(calls).toBe(1);
  });

  it("propagates terminal predicate and read errors immediately without retrying", async () => {
    let predicateCalls = 0;
    await expect(
      waitFor(
        async () => {
          predicateCalls += 1;
          return "dead";
        },
        () => {
          throw new Error("container died");
        },
        { timeoutMs: 5_000, intervalMs: 10, describe: "ready" }
      )
    ).rejects.toThrow("container died");
    expect(predicateCalls).toBe(1);

    let readCalls = 0;
    await expect(
      waitFor(
        async () => {
          readCalls += 1;
          throw new Error("docker unreachable");
        },
        () => true,
        { timeoutMs: 5_000, intervalMs: 10, describe: "ready" }
      )
    ).rejects.toThrow("docker unreachable");
    expect(readCalls).toBe(1);
  });

  it("respects AbortSignal before the first check and while sleeping between polls", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("already canceled"));
    let preReadCalled = false;
    await expect(
      waitFor(
        async () => {
          preReadCalled = true;
          return true;
        },
        Boolean,
        { timeoutMs: 5_000, intervalMs: 100, signal: preAborted.signal, describe: "pre-aborted" }
      )
    ).rejects.toThrow("already canceled");
    expect(preReadCalled).toBe(false);

    vi.useFakeTimers();
    const controller = new AbortController();
    let reads = 0;
    const pending = waitFor(
      async () => {
        reads += 1;
        return false;
      },
      Boolean,
      { timeoutMs: 10_000, intervalMs: 1_000, signal: controller.signal, describe: "mid-sleep abort" }
    );
    const rejection = expect(pending).rejects.toThrow("stop waiting");

    await vi.advanceTimersByTimeAsync(100);
    expect(reads).toBe(1);
    controller.abort(new Error("stop waiting"));
    await rejection;
    expect(reads).toBe(1);
  });
});
