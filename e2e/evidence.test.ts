import { resolve } from "node:path";
import { expect } from "vitest";

import { createComposeClient, run } from "../src/core/index.ts";
import { test } from "../src/index.ts";

const vitestBin = resolve(import.meta.dirname, "../node_modules/.bin/vitest");
const simpleFixtureDir = resolve(import.meta.dirname, "fixtures/simple");

test("evidence captures service logs, redacts sensitive forms, and stays usable after signal abort", async ({
  compose,
  evidence,
}) => {
  const secret = "e2e-secret/marker";
  const secretBase64 = Buffer.from(secret).toString("base64");

  evidence.watchServices({ services: ["worker"], tailLines: 20 });
  evidence.markSensitive(secret);
  evidence.add("custom note", async () => `raw=${secret} b64=${secretBase64} json=${JSON.stringify(secret)}`);

  const controller = new AbortController();
  const canceled = createComposeClient(compose.target, { rootDir: compose.rootDir, signal: controller.signal });
  controller.abort();
  await expect(canceled.logs("worker")).rejects.toThrow();

  const captured = await evidence.capture();

  expect(captured).toContain("--- containers for worker");
  expect(captured).toContain("--- logs for worker");
  expect(captured).toContain("worker-ready");
  expect(captured).toContain("raw=*** b64=***");
  expect(captured).not.toContain(secret);
  expect(captured).not.toContain(secretBase64);
  expect(captured).not.toContain("could not collect");
});

test("evidence.restrict drops log sections while keeping container metadata", async ({ evidence }) => {
  evidence.watchServices({ services: ["worker"], tailLines: 20 });
  evidence.restrict();

  const captured = await evidence.capture();

  expect(captured).toContain("--- containers for worker");
  expect(captured).toContain("worker");
  expect(captured).not.toContain("--- logs for worker");
  expect(captured).not.toContain("worker-ready");
});

test("failure-time evidence prints to stderr and redacts marked secrets", async () => {
  const secret = "e2e-failure-secret-token";
  const result = await run(vitestBin, ["run", "--config", "vitest.config.ts"], {
    cwd: simpleFixtureDir,
    timeoutMs: 120_000,
    env: {
      ...process.env,
      VITECOMPOSE_PROJECT: "vitecompose-e2e-evidence",
      FAIL_WITH_SECRET: secret,
    },
  });

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("--- containers for web");
  expect(result.stderr).toContain("--- logs for web");
  expect(result.stderr).toContain("secret-section: ***");
  expect(result.stderr).not.toContain(secret);
});
