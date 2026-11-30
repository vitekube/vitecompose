import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vitest";

import { waitFor } from "../../../core/index.ts";
import { test as base } from "../../../index.ts";

const test = base.extend(
  "slowFixture",
  // oxlint-disable-next-line no-empty-pattern -- Vitest requires object destructuring here.
  async ({}, { onCleanup }) => {
    await delay(30);
    await waitFor(
      async () => true,
      (ready) => ready,
      { timeoutMs: 2_000, intervalMs: 10, describe: "fixture warmup wait" }
    );
    onCleanup(async () => {
      await delay(30);
    });
    return "warm";
  }
);

test("tracks fixture setup, test body, teardown, and waits", async ({ slowFixture, scope }) => {
  expect(slowFixture).toBe("warm");
  scope.defer(async () => {
    await delay(20);
  });
  await delay(40);
  await waitFor(
    async () => {
      await delay(15);
      return "done";
    },
    (value) => value === "done",
    { timeoutMs: 2_000, intervalMs: 10, describe: "body completion wait" }
  );
});

test.for(["alpha", "beta"])("supports test.for case %s", async (label, { scope }) => {
  scope.defer(async () => {
    await delay(10);
  });
  await delay(15);
  expect(label.length).toBeGreaterThan(0);
});
