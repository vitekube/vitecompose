import { expect, inject, test as base, type ProvidedContext } from "vitest";

import { createComposeClient, type ComposeTarget } from "../core/compose.ts";
import {
  createTestProfiler,
  getActiveProfiler,
  isProfileEnabled,
  registerActiveProfiler,
  runWithProfiler,
  unregisterActiveProfiler,
  type TestProfiler,
} from "../core/profile.ts";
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

const profilingEnabled = ((): boolean => {
  const provided = inject("vitecomposeProfile");
  if (typeof provided === "boolean") return provided;
  return isProfileEnabled(undefined);
})();

const taskProfilers = new WeakMap<object, TestProfiler>();

const findProfilerFromContext = (candidate: unknown): TestProfiler | undefined => {
  if (!candidate || typeof candidate !== "object" || !("task" in candidate)) {
    return undefined;
  }
  const task = (candidate as { task?: unknown }).task;
  return task && typeof task === "object" ? taskProfilers.get(task) : undefined;
};

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  (typeof value === "object" || typeof value === "function") &&
  "then" in value &&
  typeof (value as { then?: unknown }).then === "function";

const runTestBodyWithProfiler = (profiler: TestProfiler, fn: () => unknown): unknown => {
  profiler.startBody();
  let result: unknown;
  try {
    result = runWithProfiler(profiler, fn);
  } catch (error) {
    profiler.endBody();
    throw error;
  }
  if (isPromiseLike(result)) {
    return result.then(
      (value) => {
        profiler.endBody();
        return value;
      },
      (error) => {
        profiler.endBody();
        throw error;
      }
    );
  }
  profiler.endBody();
  return result;
};

type AnyFunction = (...args: unknown[]) => unknown;

const preserveFunctionMetadata = (wrapped: AnyFunction, original: AnyFunction): void => {
  Object.defineProperty(wrapped, "toString", { value: () => original.toString(), configurable: true });
  for (const symbol of Object.getOwnPropertySymbols(original)) {
    Object.defineProperty(wrapped, symbol, {
      value: (original as unknown as Record<symbol, unknown>)[symbol],
      configurable: true,
    });
  }
};

const wrapTestHandler = (fn: AnyFunction, contextArgIndex: number | null): AnyFunction => {
  const wrapped: AnyFunction = function (this: unknown, ...args: unknown[]) {
    const profiler =
      (contextArgIndex !== null ? findProfilerFromContext(args[contextArgIndex]) : undefined) ?? getActiveProfiler();
    if (!profiler) {
      return fn.apply(this, args);
    }
    return runTestBodyWithProfiler(profiler, () => fn.apply(this, args));
  };
  preserveFunctionMetadata(wrapped, fn);
  return wrapped;
};

const wrapTestRegistrationArgs = (args: unknown[], contextArgIndex: number | null): unknown[] => {
  if (typeof args[1] === "function") {
    const next = [...args];
    next[1] = wrapTestHandler(args[1] as AnyFunction, contextArgIndex);
    return next;
  }
  if (typeof args[2] === "function") {
    const next = [...args];
    next[2] = wrapTestHandler(args[2] as AnyFunction, contextArgIndex);
    return next;
  }
  return args;
};

const CHAINABLE_MODIFIERS = new Set<string | symbol>(["concurrent", "sequential", "skip", "only", "todo", "fails"]);

/**
 * Wraps Vitest's `test` collector (and any `.extend()` / modifier chain derived from it) so the test body
 * boundary is timed separately from fixture setup and teardown. Only installed when profiling is enabled.
 */
const wrapTestForProfiling = <T extends object>(testFn: T): T => {
  const proxy: T = new Proxy(testFn, {
    apply(target, thisArg, argArray) {
      const receiver = thisArg === proxy ? target : thisArg;
      return Reflect.apply(target as unknown as AnyFunction, receiver, wrapTestRegistrationArgs(argArray, 0));
    },
    get(target, prop) {
      if (prop === "extend" || prop === "skipIf" || prop === "runIf") {
        const method = Reflect.get(target, prop, target) as AnyFunction;
        return (...args: unknown[]) => wrapTestForProfiling(method.apply(target, args) as object);
      }
      if (prop === "override") {
        const method = Reflect.get(target, prop, target) as AnyFunction;
        return (...args: unknown[]) => {
          method.apply(target, args);
          return proxy;
        };
      }
      if (prop === "for" || prop === "each") {
        const method = Reflect.get(target, prop, target) as AnyFunction;
        const contextArgIndex = prop === "for" ? 1 : null;
        return (...casesArgs: unknown[]) => {
          const register = method.apply(target, casesArgs) as AnyFunction;
          return (...registerArgs: unknown[]) => register(...wrapTestRegistrationArgs(registerArgs, contextArgIndex));
        };
      }
      const value = Reflect.get(target, prop, target);
      if (CHAINABLE_MODIFIERS.has(prop) && typeof value === "function") {
        return wrapTestForProfiling(value as object);
      }
      return value;
    },
  });
  return proxy;
};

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

const baseTest = base
  // Stops a run whose shared state could not be restored, instead of letting later tests fail misleadingly.
  // Also owns the per-test profiler lifecycle when profiling is enabled: since this is the first auto fixture,
  // its setup runs before all other fixtures and its cleanup runs after all other fixtures finish tearing down.
  .extend("environmentGuard", { auto: true }, async ({ task }, { onCleanup }) => {
    if (profilingEnabled) {
      const profiler = createTestProfiler();
      taskProfilers.set(task, profiler);
      registerActiveProfiler(profiler);
      const finalize = (): void => {
        profiler.finish();
        unregisterActiveProfiler(profiler);
        taskProfilers.delete(task);
        task.meta.vitecomposeProfile = profiler.toReport();
      };
      onCleanup(finalize);
      try {
        const state = await stateStore().read();
        if (state?.unusable) {
          throw new Error(`The Compose stack is marked unusable: ${state.unusable}`);
        }
      } catch (error) {
        finalize();
        throw error;
      }
      return;
    }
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
  .extend("compose", ({ signal, task }) =>
    createComposeClient(stackTarget(), {
      rootDir: inject("vitecomposeRoot"),
      onEnvironmentDamaged: (reason) => stateStore().markUnusable(reason),
      signal,
      profiler: profilingEnabled ? taskProfilers.get(task) : undefined,
    })
  )
  .extend("scope", async ({ task }, { onCleanup }) => {
    const scope = createScope();
    onCleanup(() => {
      const profiler = profilingEnabled ? taskProfilers.get(task) : undefined;
      return profiler ? runWithProfiler(profiler, () => scope.dispose()) : scope.dispose();
    });
    return scope;
  })
  // Collected in an afterEach hook, which Vitest runs before any fixture is torn down.
  .extend("evidence", ({ fileCompose }) => createEvidence(fileCompose))
  // For a fixture that changed shared stack state and could not put it back. Later tests then stop with this reason.
  .extend("markStackUnusable", () => (reason: string) => stateStore().markUnusable(reason));

export const test = profilingEnabled ? wrapTestForProfiling(baseTest) : baseTest;

// Without globalSetup there is no state or stack to report on. Registering the hook anyway would initialize
// `evidence` (and so `fileCompose`) a second time per failed test, repeating the setup error.
// Provided values are fixed for the whole run, so checking them once at import is enough.
if ((inject("vitecomposeStateDir") && inject("vitecomposeTarget")) || inject("vitecomposePool")?.length) {
  baseTest.afterEach(async ({ task, evidence }) => {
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

if (profilingEnabled) {
  // If fixture setup threw before the test body started, mark teardown before afterEach and fixture cleanups run.
  baseTest.afterEach(({ task }) => {
    taskProfilers.get(task)?.startTeardown();
  });
}
