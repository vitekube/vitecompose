import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vitest";

import { waitFor } from "../../../core/index.ts";
import { test } from "../../../index.ts";

test("worker B test with wait", async () => {
  const ready = await waitFor(
    async () => {
      await delay(25);
      return true;
    },
    (value) => value,
    { timeoutMs: 2_000, intervalMs: 10, describe: "worker B readiness wait" }
  );
  expect(ready).toBe(true);
});
