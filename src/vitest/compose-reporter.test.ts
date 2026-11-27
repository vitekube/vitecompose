import { describe, expect, it } from "vitest";

import { ComposeReporter } from "./compose-reporter.ts";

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
});
