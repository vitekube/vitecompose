import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startVitest } from "vitest/node";

// Runs a vitecompose test in a nested Vitest without defineComposeGlobalSetup(), as happens when
// Vitest is started from a directory that doesn't load the project's config.
describe("vitecompose test without globalSetup", () => {
  it("fails once with the actionable setup error, not a TypeError", async () => {
    const vitest = await startVitest("test", [], {
      root: join(import.meta.dirname, "__fixtures__/no-global-setup"),
      include: ["*.fixture.ts"],
      config: false,
      watch: false,
      reporters: [],
    });
    try {
      const tests = vitest.state.getTestModules().flatMap((module) => [...module.children.allTests()]);
      expect(tests).toHaveLength(1);
      const result = tests[0]!.result();
      expect(result.state).toBe("failed");
      const messages = (result.errors ?? []).map((error) => error.message);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(/^No Compose stack: /);
      expect(messages[0]).not.toMatch(/"path" argument/);
    } finally {
      await vitest.close();
    }
  }, 60_000);
});
