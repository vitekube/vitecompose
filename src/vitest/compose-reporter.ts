import { styleText } from "node:util";

import { DefaultReporter, type TestCase, type TestModule, type Vitest } from "vitest/node";

import { formatDuration } from "../core/duration.ts";
import {
  aggregateProfiles,
  formatProfileSummary,
  formatTestProfileBreakdown,
  isProfileEnabled,
  type ProfiledTestEntry,
} from "../core/profile.ts";
import "./provided.ts";
import { RequireMatchingTests } from "./require-matching-tests.ts";

type DurationTask = { result?: { duration?: number } };

export type ComposeReporterOptions = NonNullable<ConstructorParameters<typeof DefaultReporter>[0]> & {
  /**
   * Track per-test fixture setup, body, and teardown timings, `compose.*` operation counts/durations, and `waitFor`
   * waits, printing a compact breakdown next to each test and a slowest-steps summary at the end of the run.
   * Off by default. `VITECOMPOSE_PROFILE=1` enables it and `VITECOMPOSE_PROFILE=0` disables it.
   */
  profile?: boolean;
};

/**
 * Vitest's default output, with times people can read at a glance: `38.2s` instead of `38196ms`.
 * It also fails a run whose `-t` filter matched nothing, like `RequireMatchingTests`, and can optionally
 * report per-test phase and `compose.*` timing breakdowns when `profile: true` or `VITECOMPOSE_PROFILE=1` is set.
 */
export class ComposeReporter extends DefaultReporter {
  private readonly filterCheck = new RequireMatchingTests();
  private readonly profileOption: boolean | undefined;
  private profileEnabled: boolean;
  private startedAt = Date.now();

  constructor(options: ComposeReporterOptions = {}) {
    const { profile, ...reporterOptions } = options;
    super(reporterOptions);
    this.profileOption = profile;
    this.profileEnabled = isProfileEnabled(profile);
    /*
     * Replaces an internal Vitest method that its types mark private, so it has to be assigned rather than
     * overridden. If an upgrade renames it, the output returns to plain milliseconds and a unit test here fails.
     */
    Object.assign(this, {
      getDurationPrefix: (task: DurationTask): string => {
        const duration = task.result?.duration;
        if (duration == null) return "";
        const slow = duration > this.ctx.config.slowTestThreshold;
        return ` ${styleText(slow ? "yellow" : "green", formatDuration(duration))}`;
      },
    });
  }

  override onInit(vitest: Vitest): void {
    this.profileEnabled = isProfileEnabled(this.profileOption);
    super.onInit(vitest);
    this.filterCheck.onInit(vitest);
    this.startedAt = Date.now();
    vitest.provide?.("vitecomposeProfile", this.profileEnabled);
    for (const project of vitest.projects ?? []) {
      project.provide?.("vitecomposeProfile", this.profileEnabled);
    }
  }

  override onTestRunStart(...args: Parameters<DefaultReporter["onTestRunStart"]>): void {
    super.onTestRunStart(...args);
    if (this.profileEnabled) {
      // Show every test line (including fast passing tests in multi-file and non-TTY runs) so its breakdown is visible.
      this.renderSucceed = true;
    }
  }

  protected override getTestCaseSuffix(testCase: TestCase): string {
    const baseSuffix = super.getTestCaseSuffix(testCase);
    if (!this.profileEnabled) {
      return baseSuffix;
    }
    const profile = testCase.meta().vitecomposeProfile;
    if (!profile) {
      return baseSuffix;
    }
    const breakdown = formatTestProfileBreakdown(profile);
    return breakdown ? `${baseSuffix}  ${styleText("dim", breakdown)}` : baseSuffix;
  }

  override onTestRunEnd(...args: Parameters<DefaultReporter["onTestRunEnd"]>): void {
    super.onTestRunEnd(...args);
    // Vitest's own Duration line uses a private function, so the readable total is an extra line.
    this.log(`${styleText("dim", "     Total")}  ${formatDuration(Date.now() - this.startedAt)}`);
    const testModules = args[0] as readonly TestModule[];
    if (this.profileEnabled) {
      this.printProfileSummary(testModules);
    }
    this.filterCheck.onTestRunEnd(testModules);
  }

  private printProfileSummary(testModules: readonly TestModule[]): void {
    const entries: ProfiledTestEntry[] = [];
    for (const testModule of testModules) {
      for (const testCase of testModule.children.allTests()) {
        const profile = testCase.meta().vitecomposeProfile;
        if (!profile) continue;
        const durationMs =
          testCase.diagnostic()?.duration ?? profile.phases.setupMs + profile.phases.bodyMs + profile.phases.teardownMs;
        const name = testModule.relativeModuleId
          ? `${testModule.relativeModuleId} > ${testCase.fullName}`
          : testCase.fullName;
        entries.push({ name, durationMs, profile });
      }
    }
    const summaryLines = formatProfileSummary(aggregateProfiles(entries), { color: true });
    if (summaryLines.length === 0) {
      return;
    }
    this.log("");
    for (const line of summaryLines) {
      this.log(line);
    }
  }
}
