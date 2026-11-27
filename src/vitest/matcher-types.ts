import type { ContainerStateName } from "../core/compose.ts";

type ComposeMatchers<R = unknown> = {
  toBeContainerRunning: () => R;
  toBeContainerHealthy: () => R;
  toHaveContainerState: (state: ContainerStateName) => R;
  toHaveExitedWith: (code: number) => R;
};

// Kept in its own file and imported for its side effect, as with provided.ts, so the bundled types keep it.
declare module "vitest" {
  // Both parameters must match Vitest's declaration to merge with it. This form needs Vitest 5.
  interface Matchers<R, T> extends ComposeMatchers<R> {}
}
