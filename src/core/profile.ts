import { AsyncLocalStorage } from "node:async_hooks";
import { styleText } from "node:util";

import { formatDuration } from "./duration.ts";

export type ProfilePhase = "setup" | "body" | "teardown";

export type ProfileOperationGroup = "exec" | "run" | "waitFor" | "lifecycle" | "logs" | "inspect";

export type ProfileOperationStats = {
  count: number;
  durationMs: number;
};

export type ProfileWaitRecord = {
  describe: string;
  durationMs: number;
  phase: ProfilePhase;
};

export type TestProfile = {
  phases: {
    setupMs: number;
    bodyMs: number;
    teardownMs: number;
  };
  operations: Partial<Record<ProfileOperationGroup, ProfileOperationStats>>;
  waits: ProfileWaitRecord[];
};

export type TestProfiler = {
  readonly phase: ProfilePhase;
  now: () => number;
  startBody: () => void;
  endBody: () => void;
  startTeardown: () => void;
  finish: () => void;
  recordOperation: (group: ProfileOperationGroup, durationMs: number) => void;
  recordWait: (describe: string, durationMs: number) => void;
  toReport: () => TestProfile;
};

export type ProfiledTestEntry = {
  name: string;
  durationMs: number;
  profile: TestProfile;
};

export type ProfileSummaryWait = {
  testName: string;
  describe: string;
  durationMs: number;
  phase: ProfilePhase;
};

export type ProfileSummary = {
  testCount: number;
  phases: {
    setupMs: number;
    bodyMs: number;
    teardownMs: number;
  };
  operations: Partial<Record<ProfileOperationGroup, ProfileOperationStats>>;
  slowestTests: ProfiledTestEntry[];
  slowestWaits: ProfileSummaryWait[];
};

export type FormatProfileSummaryOptions = {
  maxSlowestTests?: number;
  maxSlowestWaits?: number;
  color?: boolean;
};

const OPERATION_ORDER: readonly ProfileOperationGroup[] = ["waitFor", "exec", "lifecycle", "run", "logs", "inspect"];
const MAX_WAIT_RECORDS = 100;

const profilerStorage = new AsyncLocalStorage<TestProfiler>();
const activeProfilers = new Set<TestProfiler>();
let profilingEverUsed = false;

/**
 * Resolves whether profiling is enabled.
 * `VITECOMPOSE_PROFILE=1` enables it and `VITECOMPOSE_PROFILE=0` disables it, overriding the reporter option.
 */
export const isProfileEnabled = (option?: boolean, env: NodeJS.ProcessEnv = process.env): boolean => {
  if (env.VITECOMPOSE_PROFILE === "1") return true;
  if (env.VITECOMPOSE_PROFILE === "0") return false;
  return option === true;
};

export const registerActiveProfiler = (profiler: TestProfiler): void => {
  profilingEverUsed = true;
  activeProfilers.add(profiler);
};

export const unregisterActiveProfiler = (profiler: TestProfiler): void => {
  activeProfilers.delete(profiler);
};

export const runWithProfiler = <T>(profiler: TestProfiler | undefined, fn: () => T): T => {
  if (!profiler) return fn();
  profilingEverUsed = true;
  return profilerStorage.run(profiler, fn);
};

/**
 * Returns the profiler for the current test execution context, or `undefined` when profiling is inactive.
 * Uses a single boolean check when profiling has never been activated so disabled runs pay zero ALS overhead.
 */
export const getActiveProfiler = (): TestProfiler | undefined => {
  if (!profilingEverUsed) return undefined;
  const fromStorage = profilerStorage.getStore();
  if (fromStorage) return fromStorage;
  if (activeProfilers.size === 1) {
    return activeProfilers.values().next().value;
  }
  return undefined;
};

export const createTestProfiler = (now: () => number = () => performance.now()): TestProfiler => {
  let phase: ProfilePhase = "setup";
  let phaseStartedAt = now();
  let finished = false;

  const phases = {
    setupMs: 0,
    bodyMs: 0,
    teardownMs: 0,
  };
  const operations: Partial<Record<ProfileOperationGroup, ProfileOperationStats>> = {};
  const waits: ProfileWaitRecord[] = [];

  const flushPhase = (timestamp: number): void => {
    const elapsed = Math.max(0, timestamp - phaseStartedAt);
    if (phase === "setup") {
      phases.setupMs += elapsed;
    } else if (phase === "body") {
      phases.bodyMs += elapsed;
    } else {
      phases.teardownMs += elapsed;
    }
    phaseStartedAt = timestamp;
  };

  const recordOperation = (group: ProfileOperationGroup, durationMs: number): void => {
    const clamped = Math.max(0, durationMs);
    const existing = operations[group];
    if (existing) {
      existing.count += 1;
      existing.durationMs += clamped;
    } else {
      operations[group] = { count: 1, durationMs: clamped };
    }
  };

  const recordWait = (describe: string, durationMs: number): void => {
    const clamped = Math.max(0, durationMs);
    recordOperation("waitFor", clamped);
    waits.push({ describe, durationMs: clamped, phase });
    if (waits.length > MAX_WAIT_RECORDS) {
      let shortestIndex = 0;
      for (let i = 1; i < waits.length; i += 1) {
        if (waits[i]!.durationMs < waits[shortestIndex]!.durationMs) {
          shortestIndex = i;
        }
      }
      waits.splice(shortestIndex, 1);
    }
  };

  return {
    get phase() {
      return phase;
    },
    now,
    startBody: () => {
      if (finished) return;
      flushPhase(now());
      phase = "body";
    },
    endBody: () => {
      if (finished) return;
      flushPhase(now());
      phase = "teardown";
    },
    startTeardown: () => {
      if (finished || phase === "teardown") return;
      flushPhase(now());
      phase = "teardown";
    },
    finish: () => {
      if (finished) return;
      flushPhase(now());
      finished = true;
    },
    recordOperation,
    recordWait,
    toReport: (): TestProfile => {
      const clonedOperations: Partial<Record<ProfileOperationGroup, ProfileOperationStats>> = {};
      for (const group of OPERATION_ORDER) {
        const stats = operations[group];
        if (stats && stats.count > 0) {
          clonedOperations[group] = { count: stats.count, durationMs: stats.durationMs };
        }
      }
      return {
        phases: { ...phases },
        operations: clonedOperations,
        waits: waits.map((entry) => ({ ...entry })),
      };
    },
  };
};

const sortedOperations = (
  operations: Partial<Record<ProfileOperationGroup, ProfileOperationStats>>
): [ProfileOperationGroup, ProfileOperationStats][] =>
  OPERATION_ORDER.flatMap((group): [ProfileOperationGroup, ProfileOperationStats][] => {
    const stats = operations[group];
    return stats && stats.count > 0 ? [[group, stats]] : [];
  }).toSorted((a, b) => b[1].durationMs - a[1].durationMs);

const formatOperationSegment = (group: ProfileOperationGroup, stats: ProfileOperationStats): string =>
  stats.count > 1
    ? `${group} ${formatDuration(stats.durationMs)} [${stats.count}x]`
    : `${group} ${formatDuration(stats.durationMs)}`;

/**
 * Formats a compact one-line breakdown for a single test, e.g.:
 * `(setup 1.2s · body 10.9s · teardown 320ms · waitFor 6.8s · exec 1.9s [11x])`.
 */
export const formatTestProfileBreakdown = (profile: TestProfile): string => {
  const parts: string[] = [];
  if (profile.phases.setupMs >= 0.5) {
    parts.push(`setup ${formatDuration(profile.phases.setupMs)}`);
  }
  if (profile.phases.bodyMs >= 0.5) {
    parts.push(`body ${formatDuration(profile.phases.bodyMs)}`);
  }
  if (profile.phases.teardownMs >= 0.5) {
    parts.push(`teardown ${formatDuration(profile.phases.teardownMs)}`);
  }
  for (const [group, stats] of sortedOperations(profile.operations)) {
    parts.push(formatOperationSegment(group, stats));
  }
  return parts.length > 0 ? `(${parts.join(" · ")})` : "";
};

export const aggregateProfiles = (entries: readonly ProfiledTestEntry[]): ProfileSummary => {
  const phases = { setupMs: 0, bodyMs: 0, teardownMs: 0 };
  const operations: Partial<Record<ProfileOperationGroup, ProfileOperationStats>> = {};
  const waits: ProfileSummaryWait[] = [];

  for (const entry of entries) {
    phases.setupMs += entry.profile.phases.setupMs;
    phases.bodyMs += entry.profile.phases.bodyMs;
    phases.teardownMs += entry.profile.phases.teardownMs;

    for (const group of OPERATION_ORDER) {
      const stats = entry.profile.operations[group];
      if (!stats || stats.count <= 0) continue;
      const existing = operations[group];
      if (existing) {
        existing.count += stats.count;
        existing.durationMs += stats.durationMs;
      } else {
        operations[group] = { count: stats.count, durationMs: stats.durationMs };
      }
    }

    for (const wait of entry.profile.waits) {
      waits.push({
        testName: entry.name,
        describe: wait.describe,
        durationMs: wait.durationMs,
        phase: wait.phase,
      });
    }
  }

  return {
    testCount: entries.length,
    phases,
    operations,
    slowestTests: [...entries].toSorted((a, b) => b.durationMs - a.durationMs),
    slowestWaits: waits.toSorted((a, b) => b.durationMs - a.durationMs),
  };
};

export const formatProfileSummary = (summary: ProfileSummary, options: FormatProfileSummaryOptions = {}): string[] => {
  if (summary.testCount === 0) return [];
  const maxSlowestTests = options.maxSlowestTests ?? 5;
  const maxSlowestWaits = options.maxSlowestWaits ?? 5;
  const color = options.color ?? false;
  const paint = (format: "bold" | "cyan" | "dim" | "yellow", text: string): string =>
    color ? styleText(format, text) : text;

  const lines: string[] = [];
  const testWord = summary.testCount === 1 ? "test" : "tests";
  lines.push(paint("bold", `Profile Summary (${summary.testCount} ${testWord})`));
  lines.push(
    `  ${paint("dim", "Phases    ")}  setup ${formatDuration(summary.phases.setupMs)} · body ${formatDuration(summary.phases.bodyMs)} · teardown ${formatDuration(summary.phases.teardownMs)}`
  );

  const opParts = sortedOperations(summary.operations).map(([group, stats]) => formatOperationSegment(group, stats));
  if (opParts.length > 0) {
    lines.push(`  ${paint("dim", "Operations")}  ${opParts.join(" · ")}`);
  }

  const slowestTests = summary.slowestTests.slice(0, maxSlowestTests);
  if (slowestTests.length > 0) {
    lines.push(`  ${paint("dim", "Slowest tests")}`);
    const durationWidth = Math.max(6, ...slowestTests.map((entry) => formatDuration(entry.durationMs).length));
    for (const entry of slowestTests) {
      const duration = formatDuration(entry.durationMs).padStart(durationWidth);
      const breakdown = formatTestProfileBreakdown(entry.profile);
      const suffix = breakdown ? `  ${paint("dim", breakdown)}` : "";
      lines.push(`    ${paint("yellow", duration)}  ${entry.name}${suffix}`);
    }
  }

  const slowestWaits = summary.slowestWaits.slice(0, maxSlowestWaits);
  if (slowestWaits.length > 0) {
    lines.push(`  ${paint("dim", "Slowest waits")}`);
    const durationWidth = Math.max(6, ...slowestWaits.map((entry) => formatDuration(entry.durationMs).length));
    for (const wait of slowestWaits) {
      const duration = formatDuration(wait.durationMs).padStart(durationWidth);
      lines.push(
        `    ${paint("cyan", duration)}  ${wait.describe}  ${paint("dim", `[${wait.testName} (${wait.phase})]`)}`
      );
    }
  }

  return lines;
};
