import { defineConfig } from "vitest/config";

import { ComposeReporter } from "../../../src/node.ts";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.spec.ts"],
    globalSetup: ["./compose.setup.ts"],
    reporters: [new ComposeReporter()],
    fileParallelism: false,
    testTimeout: 120_000,
    teardownTimeout: 60_000,
  },
});
