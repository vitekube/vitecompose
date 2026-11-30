import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestCase, TestModule, Vitest } from "vitest/node";

import type { TestProfile } from "../core/profile.ts";
import { ComposeReporter } from "./compose-reporter.ts";

const savedProfileEnv = process.env.VITECOMPOSE_PROFILE;

afterEach(() => {
  if (savedProfileEnv === undefined) {
    delete process.env.VITECOMPOSE_PROFILE;
  } else {
    process.env.VITECOMPOSE_PROFILE = savedProfileEnv;
  }
});

const makeMockTestCase = (options: { name: string; duration: number; profile?: TestProfile }): TestCase =>
  ({
    fullName: options.name,
    task: { result: { duration: options.duration } },
    result: () => ({ state: "passed" }),
    diagnostic: () => ({ duration: options.duration }),
    meta: () => (options.profile ? { vitecomposeProfile: options.profile } : {}),
  }) as unknown as TestCase;

const makeMockModule = (relativeModuleId: string, tests: TestCase[]): TestModule =>
  ({
    relativeModuleId,
    children: {
      allTests: () => tests[Symbol.iterator](),
    },
  }) as unknown as TestModule;

describe("ComposeReporter", () => {
  it("formats task durations cleanly via getDurationPrefix", () => {
    const reporter = new ComposeReporter();
    Object.assign(reporter, { ctx: { config: { slowTestThreshold: 500 } } });
    const getDurationPrefix = (reporter as unknown as { getDurationPrefix: (task: unknown) => string })
      .getDurationPrefix;
    expect(getDurationPrefix({ result: { duration: 450 } })).toContain("450ms");
    expect(getDurationPrefix({ result: { duration: 38_196 } })).toContain("38.2s");
    expect(getDurationPrefix({ result: {} })).toBe("");
  });

  it("keeps profiling off by default with no change to suffix or end-of-run output", () => {
    delete process.env.VITECOMPOSE_PROFILE;
    const reporter = new ComposeReporter();
    const logs: string[] = [];
    const provide = vi.fn();
    Object.assign(reporter, {
      ctx: { config: { slowTestThreshold: 500 }, logger: { log: () => {} } },
      log: (line: string) => logs.push(stripVTControlCharacters(line)),
    });

    const mockVitest = {
      config: { slowTestThreshold: 500 },
      logger: { log: () => {}, printBanner: () => {} },
      provide,
      projects: [],
    } as unknown as Vitest;
    reporter.onInit(mockVitest);
    expect(provide).toHaveBeenCalledWith("vitecomposeProfile", false);

    const profile: TestProfile = {
      phases: { setupMs: 1_200, bodyMs: 2_000, teardownMs: 100 },
      operations: { exec: { count: 3, durationMs: 500 } },
      waits: [{ describe: 'service "web" to become healthy', durationMs: 1_000, phase: "setup" }],
    };
    const testCase = makeMockTestCase({ name: "my test", duration: 3_300, profile });
    const getTestCaseSuffix = (reporter as unknown as { getTestCaseSuffix: (tc: TestCase) => string })
      .getTestCaseSuffix;
    const suffix = stripVTControlCharacters(getTestCaseSuffix.call(reporter, testCase));
    expect(suffix).toContain("3.3s");
    expect(suffix).not.toContain("setup");
    expect(suffix).not.toContain("exec");

    const mod = makeMockModule("web.test.ts", [testCase]);
    // Invoke private summary helper via onTestRunEnd without DefaultReporter printing full Vitest footer.
    vi.spyOn(Object.getPrototypeOf(ComposeReporter.prototype), "onTestRunEnd").mockImplementation(() => {});
    reporter.onTestRunEnd([mod], [], "passed");
    vi.restoreAllMocks();

    expect(logs.some((line) => line.includes("Profile Summary"))).toBe(false);
  });

  it("renders per-test breakdowns and multi-module summary when enabled via reporter option", () => {
    delete process.env.VITECOMPOSE_PROFILE;
    const reporter = new ComposeReporter({ profile: true });
    const logs: string[] = [];
    const rootProvide = vi.fn();
    const projectProvide = vi.fn();
    Object.assign(reporter, {
      ctx: { config: { slowTestThreshold: 500 }, logger: { log: () => {} } },
      log: (line: string) => logs.push(stripVTControlCharacters(line)),
    });

    const mockVitest = {
      config: { slowTestThreshold: 500 },
      logger: { log: () => {}, printBanner: () => {} },
      provide: rootProvide,
      projects: [{ provide: projectProvide }],
    } as unknown as Vitest;
    reporter.onInit(mockVitest);
    expect(rootProvide).toHaveBeenCalledWith("vitecomposeProfile", true);
    expect(projectProvide).toHaveBeenCalledWith("vitecomposeProfile", true);

    const profileA: TestProfile = {
      phases: { setupMs: 1_200, bodyMs: 10_900, teardownMs: 300 },
      operations: {
        waitFor: { count: 1, durationMs: 6_800 },
        exec: { count: 11, durationMs: 1_900 },
      },
      waits: [{ describe: "HTTP ready at http://127.0.0.1:8080/", durationMs: 6_800, phase: "body" }],
    };
    const profileB: TestProfile = {
      phases: { setupMs: 200, bodyMs: 800, teardownMs: 50 },
      operations: {
        lifecycle: { count: 2, durationMs: 500 },
        logs: { count: 1, durationMs: 40 },
      },
      waits: [],
    };
    const testA = makeMockTestCase({ name: "my test", duration: 12_400, profile: profileA });
    const testB = makeMockTestCase({ name: "worker 2 test", duration: 1_050, profile: profileB });

    const getTestCaseSuffix = (reporter as unknown as { getTestCaseSuffix: (tc: TestCase) => string })
      .getTestCaseSuffix;
    const suffixA = stripVTControlCharacters(getTestCaseSuffix.call(reporter, testA));
    expect(suffixA).toBe(" 12.4s  (setup 1.2s · body 10.9s · teardown 300ms · waitFor 6.8s · exec 1.9s [11x])");

    vi.spyOn(Object.getPrototypeOf(ComposeReporter.prototype), "onTestRunEnd").mockImplementation(() => {});
    reporter.onTestRunEnd([makeMockModule("a.test.ts", [testA]), makeMockModule("b.test.ts", [testB])], [], "passed");
    vi.restoreAllMocks();

    const output = logs.join("\n");
    expect(output).toContain("Profile Summary (2 tests)");
    expect(output).toContain("setup 1.4s · body 11.7s · teardown 350ms");
    expect(output).toContain("waitFor 6.8s · exec 1.9s [11x] · lifecycle 500ms [2x] · logs 40ms");
    expect(output).toContain("a.test.ts > my test");
    expect(output).toContain("b.test.ts > worker 2 test");
    expect(output).toContain("HTTP ready at http://127.0.0.1:8080/");
  });

  it("enables profiling via VITECOMPOSE_PROFILE=1 and disables it via VITECOMPOSE_PROFILE=0", () => {
    process.env.VITECOMPOSE_PROFILE = "1";
    const envReporter = new ComposeReporter();
    const provideOn = vi.fn();
    envReporter.onInit({
      config: { slowTestThreshold: 500 },
      logger: { log: () => {}, printBanner: () => {} },
      provide: provideOn,
      projects: [],
    } as unknown as Vitest);
    expect(provideOn).toHaveBeenCalledWith("vitecomposeProfile", true);

    process.env.VITECOMPOSE_PROFILE = "0";
    const overriddenReporter = new ComposeReporter({ profile: true });
    const provideOff = vi.fn();
    overriddenReporter.onInit({
      config: { slowTestThreshold: 500 },
      logger: { log: () => {}, printBanner: () => {} },
      provide: provideOff,
      projects: [],
    } as unknown as Vitest);
    expect(provideOff).toHaveBeenCalledWith("vitecomposeProfile", false);
  });
});
