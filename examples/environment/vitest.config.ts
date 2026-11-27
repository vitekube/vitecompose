import { ComposeReporter } from "vitecompose/node";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./compose.setup.ts"],
    reporters: [new ComposeReporter()],
    fileParallelism: false,
    testTimeout: 120_000,
    teardownTimeout: 60_000,
  },
});
