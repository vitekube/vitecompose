import { expect, inject, test as base } from "vitest";

import { createComposeClient, type ComposeTarget } from "../core/compose.ts";
import { createScope } from "../core/scope.ts";
import { createStackStateStore } from "../stack/state.ts";
import { createEvidence } from "./evidence.ts";
import { toBeContainerHealthy, toBeContainerRunning, toHaveContainerState, toHaveExitedWith } from "./matchers.ts";
import "./matcher-types.ts";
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

const stackTarget = (): ComposeTarget => {
  const target = inject("vitecomposeTarget") as ComposeTarget | undefined;
  if (!target) {
    throw missingSetupError();
  }
  return target;
};

const stateStore = () => {
  const stateDir = inject("vitecomposeStateDir") as string | undefined;
  if (!stateDir) {
    throw missingSetupError();
  }
  return createStackStateStore(stateDir);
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
if (inject("vitecomposeStateDir") && inject("vitecomposeTarget")) {
  test.afterEach(async ({ task, evidence }) => {
    if (task.result?.state === "fail") {
      await stateStore()
        .markFailed()
        .catch(() => {});
      const output = await evidence.capture();
      if (output) {
        console.error(output);
      }
    }
  });
}
