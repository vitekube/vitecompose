import { expect, inject, test as base, type ProvidedContext } from "vitest";

import { createComposeClient, type ComposeTarget } from "../core/compose.ts";
import { createScope } from "../core/scope.ts";
import { poolMemberIndex } from "../stack/pool.ts";
import { createStackStateStore } from "../stack/state.ts";
import { createEvidence } from "./evidence.ts";
import { toBeContainerHealthy, toBeContainerRunning, toHaveContainerState, toHaveExitedWith } from "./matchers.ts";
import "./matcher-types.ts";
import type { ProvidedPoolMember } from "./provided.ts";
import "./provided.ts";

expect.extend({
  toBeContainerRunning,
  toBeContainerHealthy,
  toHaveContainerState,
  toHaveExitedWith,
});

/** Reports a forgotten (or never loaded) setup clearly, instead of a TypeError from deeper inside. */
const missingSetupError = () =>
  new Error(
    "No Compose stack: add a file that exports defineComposeGlobalSetup() to `globalSetup` in your Vitest config. " +
      "If it is already there, check that Vitest loaded that config: run it from the config's directory or pass `--config`."
  );

type WorkerStack = { target: ComposeTarget; stateDir: string; provided?: Record<string, unknown> };

/** The stack this worker uses: the single stack, or the pool member matching Vitest's `VITEST_POOL_ID`. */
const workerStack = (): WorkerStack => {
  const pool = inject("vitecomposePool") as ProvidedPoolMember[] | undefined;
  if (pool && pool.length > 0) {
    return pool[poolMemberIndex(process.env.VITEST_POOL_ID, pool.length)]!;
  }
  const target = inject("vitecomposeTarget") as ComposeTarget | undefined;
  const stateDir = inject("vitecomposeStateDir") as string | undefined;
  if (!target || !stateDir) {
    throw missingSetupError();
  }
  return { target, stateDir };
};

const stackTarget = (): ComposeTarget => workerStack().target;

const stateStore = () => createStackStateStore(workerStack().stateDir);

/**
 * Reads a value the setup hook passed to `provide`, for the Compose stack this worker uses.
 * With a pool, each stack has its own values. With a single stack, this is the same as Vitest's `inject`.
 */
// oxlint-disable-next-line typescript/no-redundant-type-constituents -- matches Vitest's own `inject`.
export const injectStack = <K extends keyof ProvidedContext & string>(key: K): ProvidedContext[K] => {
  const pool = inject("vitecomposePool") as ProvidedPoolMember[] | undefined;
  if (pool && pool.length > 0) {
    return workerStack().provided?.[key] as ProvidedContext[K];
  }
  return inject(key);
};

export const test = base
  // Stops a run whose shared state could not be restored, instead of letting later tests fail misleadingly.
  .extend("environmentGuard", { auto: true }, async () => {
    const state = await stateStore().read();
    if (state?.unusable) {
      throw new Error(`The Compose stack is marked unusable: ${state.unusable}`);
    }
  })
  // For file-scoped fixtures, such as pausing a worker for a whole file. Not tied to any one test's signal.
  // oxlint-disable-next-line no-empty-pattern -- Vitest requires object destructuring here.
  .extend("fileCompose", { scope: "file" }, ({}) =>
    createComposeClient(stackTarget(), {
      rootDir: inject("vitecomposeRoot"),
      onEnvironmentDamaged: (reason) => stateStore().markUnusable(reason),
    })
  )
  .extend("compose", ({ signal }) =>
    createComposeClient(stackTarget(), {
      rootDir: inject("vitecomposeRoot"),
      onEnvironmentDamaged: (reason) => stateStore().markUnusable(reason),
      signal,
    })
  )
  // oxlint-disable-next-line no-empty-pattern -- Vitest requires object destructuring here.
  .extend("scope", async ({}, { onCleanup }) => {
    const scope = createScope();
    onCleanup(() => scope.dispose());
    return scope;
  })
  // Collected in an afterEach hook, which Vitest runs before any fixture is torn down.
  .extend("evidence", ({ fileCompose }) => createEvidence(fileCompose))
  // For a fixture that changed shared stack state and could not put it back. Later tests then stop with this reason.
  .extend("markStackUnusable", () => (reason: string) => stateStore().markUnusable(reason));

// Without globalSetup there is no state or stack to report on. Registering the hook anyway would initialize
// `evidence` (and so `fileCompose`) a second time per failed test, repeating the setup error.
// Provided values are fixed for the whole run, so checking them once at import is enough.
if ((inject("vitecomposeStateDir") && inject("vitecomposeTarget")) || inject("vitecomposePool")?.length) {
  test.afterEach(async ({ task, evidence }) => {
    if (task.result?.state === "fail") {
      await stateStore()
        .markFailed()
        .catch(() => {});
      const output = await evidence.capture();
      if (output) {
        // With a pool, the stack's name says which one to inspect, or which one VITECOMPOSE_KEEP_ON_FAILURE kept.
        const header = inject("vitecomposePool")?.length ? `--- stack ${stackTarget().projectName}\n` : "";
        console.error(`${header}${output}`);
      }
    }
  });
}
