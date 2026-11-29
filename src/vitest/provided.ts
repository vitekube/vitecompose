import type { ComposeTarget } from "../core/compose.ts";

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
  }
}
