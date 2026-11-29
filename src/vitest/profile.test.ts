import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { startVitest } from "vitest/node";

import { ComposeReporter } from "./compose-reporter.ts";

const fixtureRoot = join(import.meta.dirname, "__fixtures__/profile");
const savedProfileEnv = process.env.VITECOMPOSE_PROFILE;

afterEach(() => {
  if (savedProfileEnv === undefined) {
    delete process.env.VITECOMPOSE_PROFILE;
  } else {
    process.env.VITECOMPOSE_PROFILE = savedProfileEnv;
  }
});

const runProfileFixture = async (options: { reporterProfile?: boolean; maxWorkers?: number } = {}) => {
  const logs: string[] = [];
  const reporter = new ComposeReporter(
    options.reporterProfile !== undefined ? { profile: options.reporterProfile, isTTY: false } : { isTTY: false }
  );
  reporter.log = (...messages: unknown[]) => {
    logs.push(messages.map((part) => stripVTControlCharacters(String(part))).join(" "));
  };

  const vitest = await startVitest("test", [], {
    root: fixtureRoot,
    include: ["*.fixture.ts"],
    globalSetup: ["./mock-setup.ts"],
    config: false,
    watch: false,
    maxWorkers: options.maxWorkers ?? 2,
    reporters: [reporter],
  });
  try {
    const tests = vitest.state.getTestModules().flatMap((mod) => [...mod.children.allTests()]);
    return { tests, output: logs.join("\n") };
  } finally {
    await vitest.close();
  }
};

describe("Vitest worker-to-reporter profiling integration", () => {
  it("records no profile metadata and prints no profile summary when off by default", async () => {
    delete process.env.VITECOMPOSE_PROFILE;
    const { tests, output } = await runProfileFixture();

    expect(tests).toHaveLength(4);
    for (const testCase of tests) {
      expect(testCase.result().state).toBe("passed");
      expect(testCase.meta().vitecomposeProfile).toBeUndefined();
    }
    expect(output).not.toContain("Profile Summary");
  }, 60_000);

  it("collects phase timings, waits, and multi-worker summaries when enabled via ComposeReporter({ profile: true })", async () => {
    delete process.env.VITECOMPOSE_PROFILE;
    const { tests, output } = await runProfileFixture({ reporterProfile: true, maxWorkers: 2 });

    expect(tests).toHaveLength(4);
    for (const testCase of tests) {
      expect(testCase.result().state).toBe("passed");
      expect(testCase.meta().vitecomposeProfile).toBeDefined();
    }

    const mainTest = tests.find((t) => t.name === "tracks fixture setup, test body, teardown, and waits")!;
    const mainProfile = mainTest.meta().vitecomposeProfile!;
    expect(mainProfile.phases.setupMs).toBeGreaterThanOrEqual(20);
    expect(mainProfile.phases.bodyMs).toBeGreaterThanOrEqual(45);
    expect(mainProfile.phases.teardownMs).toBeGreaterThanOrEqual(40);
    expect(mainProfile.operations.waitFor?.count).toBe(2);
    expect(mainProfile.waits.map((w) => [w.describe, w.phase])).toEqual([
      ["fixture warmup wait", "setup"],
      ["body completion wait", "body"],
    ]);

    const workerBTest = tests.find((t) => t.name === "worker B test with wait")!;
    const workerBProfile = workerBTest.meta().vitecomposeProfile!;
    expect(workerBProfile.waits).toHaveLength(1);
    expect(workerBProfile.waits[0]!.describe).toBe("worker B readiness wait");

    expect(output).toContain("Profile Summary (4 tests)");
    expect(output).toContain("Phases");
    expect(output).toContain("Operations");
    expect(output).toContain("Slowest tests");
    expect(output).toContain("Slowest waits");
    expect(output).toContain("body completion wait");
    expect(output).toContain("worker B readiness wait");
  }, 60_000);

  it("activates profiling when VITECOMPOSE_PROFILE=1 is set with default ComposeReporter()", async () => {
    process.env.VITECOMPOSE_PROFILE = "1";
    const { tests, output } = await runProfileFixture({ maxWorkers: 2 });

    expect(tests).toHaveLength(4);
    for (const testCase of tests) {
      expect(testCase.result().state).toBe("passed");
      expect(testCase.meta().vitecomposeProfile).toBeDefined();
    }
    expect(output).toContain("Profile Summary (4 tests)");
    expect(output).toContain("fixture warmup wait");
  }, 60_000);
});
