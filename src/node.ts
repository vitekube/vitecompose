// Entry point for code running in Vitest's main process: globalSetup files and vitest.config.ts.
// It must not import the `vitest` runtime, which only works inside test workers.
export {
  defineComposeGlobalSetup,
  type ComposeGlobalSetupOptions,
  type ComposeSetupContext,
  type ManagedStackOptions,
} from "./vitest/global-setup.ts";
export type { EnvironmentSpec, ImageSpec, StageContext, StageSpec } from "./vitest/environment.ts";
export { ComposeReporter, type ComposeReporterOptions } from "./vitest/compose-reporter.ts";
export { RequireMatchingTests } from "./vitest/require-matching-tests.ts";
