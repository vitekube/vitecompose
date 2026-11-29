import { defineConfig } from "vitest/config";

import { ComposeReporter } from "../../../src/node.ts";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.spec.ts"],
    globalSetup: ["./compose.setup.ts"],
    reporters: [new ComposeReporter()],
    // One stack per worker, so files run in parallel.
    maxWorkers: 2,
    testTimeout: 120_000,
    teardownTimeout: 60_000,
  },
});
