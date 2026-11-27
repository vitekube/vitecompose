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

/** Reports a forgotten setup clearly, instead of a TypeError from the Compose client. */
const stackTarget = (): ComposeTarget => {
  const target = inject("vitecomposeTarget") as ComposeTarget | undefined;
  if (!target) {
    throw new Error(
      "No Compose stack: add a file that exports defineComposeGlobalSetup() to `globalSetup` in your Vitest config."
    );
  }
  return target;
};

const stateStore = () => createStackStateStore(inject("vitecomposeStateDir"));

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
