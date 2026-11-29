import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect } from "vitest";

import { injectStack, test } from "../../../src/index.ts";

const BARRIER_TIMEOUT_MS = 60_000;

/**
 * Both files wait here until both have started, which only happens if they run at the same time.
 * Each then reports which stack it ran on, for the contract test to compare.
 */
export const poolTest = (file: string): void => {
  test(`${file} runs on its own pool stack`, async ({ compose, evidence }) => {
    evidence.watchServices(["web"]);
    const reportDir = process.env.POOL_REPORT_DIR;
    if (!reportDir) throw new Error("POOL_REPORT_DIR is not set");

    await writeFile(join(reportDir, `${file}.started`), "");
    const deadline = Date.now() + BARRIER_TIMEOUT_MS;
    while ((await readdir(reportDir)).filter((name) => name.endsWith(".started")).length < 2) {
      if (Date.now() > deadline) throw new Error("the other file never started, so files did not run in parallel");
      await delay(100);
    }

    const url = await compose.url("web", 80);
    expect(injectStack("poolWebUrl")).toBe(url);
    expect((await fetch(url)).status).toBe(200);
    await writeFile(
      join(reportDir, `${file}.json`),
      JSON.stringify({
        project: compose.target.projectName,
        poolId: process.env.VITEST_POOL_ID,
        member: injectStack("poolMember"),
      })
    );

    if (process.env.POOL_FAIL_FILE === file) {
      throw new Error(`deliberate failure in ${file}`);
    }
  });
};
