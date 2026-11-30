import { getActiveProfiler } from "./profile.ts";

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export type WaitBackoff = {
  /** Delay in milliseconds before the first retry. */
  initial: number;
  /** Maximum delay in milliseconds between retries. */
  max: number;
  /** Multiplier applied after each retry. Defaults to `2`. */
  factor?: number;
};

export type WaitInterval = number | WaitBackoff;

export type WaitOptions = {
  timeoutMs: number;
  intervalMs?: WaitInterval;
  signal?: AbortSignal;
};

const DEFAULT_WAIT_INTERVAL: WaitBackoff = { initial: 100, max: 1_000, factor: 2 };

export const createDelaySchedule = (interval: WaitInterval): (() => number) => {
  if (typeof interval === "number") {
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new RangeError(`waitFor intervalMs must be a positive finite number, got ${interval}`);
    }
    return () => interval;
  }

  const { initial, max, factor = 2 } = interval;
  if (!Number.isFinite(initial) || initial <= 0) {
    throw new RangeError(`waitFor intervalMs.initial must be a positive finite number, got ${initial}`);
  }
  if (!Number.isFinite(max) || max < initial) {
    throw new RangeError(`waitFor intervalMs.max (${max}) must be a finite number >= initial (${initial})`);
  }
  if (!Number.isFinite(factor) || factor < 1) {
    throw new RangeError(`waitFor intervalMs.factor must be a finite number >= 1, got ${factor}`);
  }

  let current = initial;
  return () => {
    const delayMs = current;
    current = Math.min(max, current * factor);
    return delayMs;
  };
};

export class WaitTimeoutError extends Error {
  override name = "WaitTimeoutError";
  readonly lastState: unknown;
  constructor(what: string, timeoutMs: number, lastState: unknown) {
    const state = lastState === undefined ? "" : ` Last state: ${JSON.stringify(lastState)}`;
    super(`Timed out after ${timeoutMs}ms waiting for ${what}.${state}`);
    this.lastState = lastState;
  }
}

export type WaitForOptions<T> = WaitOptions & {
  /** Named in the timeout error. */
  describe: string;
  /**
   * Produces what the timeout error reports. It is opt-in because observed values can hold secrets,
   * such as a container's environment, so return only fields that are safe to print.
   */
  summarize?: (value: T) => unknown;
};

const waitForLoop = async <T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  options: WaitForOptions<T>
): Promise<T> => {
  const nextDelay = createDelaySchedule(options.intervalMs ?? DEFAULT_WAIT_INTERVAL);
  const deadline = Date.now() + options.timeoutMs;

  while (true) {
    options.signal?.throwIfAborted();
    const value = await read();
    if (predicate(value)) {
      return value;
    }
    options.signal?.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new WaitTimeoutError(options.describe, options.timeoutMs, options.summarize?.(value));
    }
    const sleepMs = Math.min(nextDelay(), remainingMs);
    await sleep(sleepMs, options.signal);
  }
};

/**
 * Polls `read` until `predicate` accepts the value, and returns that value.
 * An error from `read` or `predicate` ends the wait: broken access must not look like "not ready yet",
 * and a predicate can throw to report a terminal failure immediately.
 */
export const waitFor = async <T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  options: WaitForOptions<T>
): Promise<T> => {
  const profiler = getActiveProfiler();
  if (!profiler) {
    return waitForLoop(read, predicate, options);
  }
  const startedAt = profiler.now();
  try {
    return await waitForLoop(read, predicate, options);
  } finally {
    profiler.recordWait(options.describe, profiler.now() - startedAt);
  }
};
