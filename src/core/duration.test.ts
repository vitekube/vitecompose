import { describe, expect, it } from "vitest";

import { formatDuration } from "./duration.ts";

describe("formatDuration", () => {
  it("formats milliseconds, seconds, minutes and hours cleanly", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(999.4)).toBe("999ms");
    expect(formatDuration(999.6)).toBe("1.0s");
    expect(formatDuration(38_196)).toBe("38.2s");
    expect(formatDuration(59_999)).toBe("1m 0s");
    expect(formatDuration(246_000)).toBe("4m 6s");
    expect(formatDuration(3_723_000)).toBe("1h 2m 3s");
  });
});
