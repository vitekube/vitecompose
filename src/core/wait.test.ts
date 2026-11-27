import { describe, expect, it } from "vitest";

import { waitFor, WaitTimeoutError } from "./wait.ts";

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

  it("throws WaitTimeoutError with summarized last state", async () => {
    await expect(
      waitFor(
        async () => ({ phase: "starting", secret: "nope" }),
        () => false,
        {
          timeoutMs: 30,
          intervalMs: 10,
          describe: "ready",
          summarize: (value) => ({ phase: value.phase }),
        }
      )
    ).rejects.toThrow(WaitTimeoutError);
  });

  it("propagates terminal predicate errors immediately", async () => {
    await expect(
      waitFor(
        async () => "dead",
        () => {
          throw new Error("container died");
        },
        { timeoutMs: 5_000, intervalMs: 10, describe: "ready" }
      )
    ).rejects.toThrow("container died");
  });
});
