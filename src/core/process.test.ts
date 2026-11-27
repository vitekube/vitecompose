import { describe, expect, it } from "vitest";

import { CommandFailedError, run, runChecked } from "./process.ts";

describe("process helpers", () => {
  it("captures stdout, stdin and nonzero exit codes", async () => {
    const ok = await run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
      input: "hello",
      timeoutMs: 5_000,
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toBe("hello");

    const fail = await run(process.execPath, ["-e", "process.exit(3)"], { timeoutMs: 5_000 });
    expect(fail.status).toBe(3);
  });

  it("hides arguments and output for private commands on failure", async () => {
    await expect(
      runChecked(process.execPath, ["-e", "console.error('top-secret'); process.exit(1)"], {
        timeoutMs: 5_000,
        private: true,
      })
    ).rejects.toSatisfy((error: unknown) => {
      return error instanceof CommandFailedError && !error.message.includes("top-secret") && error.result === undefined;
    });
  });
});
