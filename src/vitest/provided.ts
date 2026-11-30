import type { ComposeTarget } from "../core/compose.ts";
import type { TestProfile } from "../core/profile.ts";

/** One pool stack, as tests see it. */
export type ProvidedPoolMember = {
  target: ComposeTarget;
  stateDir: string;
  /** Values the setup hook passed to `provide` for this stack. */
  provided: Record<string, unknown>;
};

declare module "vitest" {
  export interface ProvidedContext {
    /** Set for a single stack. */
    vitecomposeTarget: ComposeTarget;
    vitecomposeRoot: string;
    /** Set for a single stack. */
    vitecomposeStateDir: string;
    /** Set instead of `vitecomposeTarget` and `vitecomposeStateDir` when `stack.pool` is above 1. */
    vitecomposePool: ProvidedPoolMember[];
    /** Set by `ComposeReporter` to propagate profiling configuration to test workers. */
    vitecomposeProfile?: boolean;
  }

  export interface TaskMeta {
    /** Per-test timing breakdown collected when profiling is enabled. */
    vitecomposeProfile?: TestProfile;
  }
}
