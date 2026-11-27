import { expect } from "vitest";

import { test } from "../../../src/index.ts";

test("simple fixture responds over HTTP", async ({ compose, evidence }) => {
  evidence.watchServices(["web"]);

  const secret = process.env.FAIL_WITH_SECRET;
  if (secret) {
    evidence.markSensitive(secret);
    evidence.add("secret note", async () => `secret-section: ${secret}`);
    throw new Error("deliberate secret failure");
  }

  if (process.env.FAIL_TEST === "1") {
    throw new Error("deliberate failure");
  }

  const url = await compose.waitForHttp("web", 80);
  expect((await fetch(url)).status).toBe(200);
});
