import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProvidedContext } from "vitest";
import type { TestProject } from "vitest/node";

import { createComposeClient, type ComposeClient, type ComposeTarget } from "../core/compose.ts";
import { formatDuration } from "../core/duration.ts";
import { killOwnedChildren } from "../core/process.ts";
import { createScope, type Scope } from "../core/scope.ts";
import {
  buildOwnershipOverrideYaml,
  deleteProjectDetached,
  findExistingProject,
  listComposeServices,
} from "../stack/docker.ts";
import { decideExistingStack, isLockLive, isProcessAlive, type RunLock } from "../stack/lock.ts";
import { createStackStateStore, type StackState, type StackStateStore } from "../stack/state.ts";
import { prepareEnvironment, type EnvironmentSpec } from "./environment.ts";
import "./provided.ts";

export type ManagedStackOptions = {
  /** The VITECOMPOSE_PROJECT environment variable overrides this, for example to use one stack per worktree. */
  name: string;
  /** Path(s) to Docker Compose YAML file(s), relative to Vitest's root. */
  composeFile: string | readonly string[];
  /** Optional `.env` file passed via `--env-file`, relative to Vitest's root. */
  envFile?: string;
  /** Optional working directory for Compose commands. Defaults to the first Compose file's directory. */
  cwd?: string;
  /** Keep the stack between runs and reuse it. Otherwise each run gets a fresh stack and deletes it afterward. */
  reuse?: boolean;
  /**
   * Default services to start when no `environment.stages` are declared.
   * Omit to start all non-profiled services in the Compose file.
   */
  services?: readonly string[];
  /** Default Compose profiles to enable when no `environment.stages` are declared. */
  profiles?: readonly string[];
  /** Pass `--build` on `docker compose up` when no `environment.stages` are declared. */
  build?: boolean;
  /** Wait for healthy services on startup when no `environment.stages` are declared. Defaults to `true`. */
  wait?: boolean;
};

export type ComposeSetupContext = {
  compose: ComposeClient;
  target: ComposeTarget;
  /** Disposed at the end of the run, for long-lived per-run resources. */
  scope: Scope;
  /** Passes a JSON-serializable value to tests, read there with Vitest's `inject`. */
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- matches Vitest's own `provide`.
  provide: <K extends keyof ProvidedContext & string>(key: K, value: ProvidedContext[K]) => void;
};

export type ComposeGlobalSetupOptions = {
  stack: ManagedStackOptions;
  /** What the stack contains: images and ordered stages. Reruns do only the work whose inputs changed. */
  environment?: EnvironmentSpec;
  /** Runs on every run, after the environment is ready. For per-run resources and `provide()` values. */
  setup?: (context: ComposeSetupContext) => Promise<void>;
  /** How long to wait for another run on the same stack. Defaults to failing immediately. */
  lockWaitMs?: number;
};

const LOCK_TTL_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const LOCK_POLL_MS = 2_000;
const MARKER = "vitecompose";

const log = (message: string): void => console.log(`[vitecompose] ${message}`);

/** `vitest list` runs global setup even though it only collects tests, and collecting needs no stack. */
const isListCommand = (): boolean => process.argv.slice(2)[0] === "list";

const lockEnvironment = () => ({ now: Date.now(), hostname: hostname(), isProcessAlive });
const lockIsLive = (lock: RunLock | undefined): boolean => isLockLive(lock, lockEnvironment());
const describeLock = (lock: RunLock | undefined): string =>
  lock ? `process ${lock.pid} on ${lock.hostname}` : "another run";

/** Deterministic per project name, so a later run can find and clean up after a killed one. */
const privateDirectory = (name: string): string => join(tmpdir(), "vitecompose", name);

const sanitizeProjectName = (name: string): string => {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^[^a-z0-9]+/, "");
  if (!cleaned) {
    throw new Error(`Invalid Docker Compose project name: "${name}"`);
  }
  return cleaned;
};

const readStateIfReachable = async (store: StackStateStore): Promise<StackState | null> => {
  try {
    return await store.read();
  } catch {
    return null;
  }
};

type OwnedStack = {
  target: ComposeTarget;
  stateDir: string;
};

/** Provisions the Docker Compose stack for a run and cleans up after it. Use as default export of a globalSetup file. */
export const defineComposeGlobalSetup =
  (options: ComposeGlobalSetupOptions) =>
  async (project: TestProject): Promise<(() => Promise<void>) | undefined> => {
    if (isListCommand()) {
      return undefined;
    }

    const vitestRoot = project.config.root;
    const rawName = process.env.VITECOMPOSE_PROJECT?.trim() || options.stack.name;
    const projectName = sanitizeProjectName(rawName);
    const wantReuse = options.stack.reuse ?? false;
    const lifecycle = wantReuse ? "reuse" : "fresh";
    const lockWaitMs = options.lockWaitMs ?? 0;

    const rawFiles = Array.isArray(options.stack.composeFile)
      ? [...options.stack.composeFile]
      : [options.stack.composeFile];
    if (rawFiles.length === 0) {
      throw new Error("stack.composeFile must specify at least one Compose file");
    }
    const userComposeFiles = rawFiles.map((file) => resolve(vitestRoot, file));
    const cwd = options.stack.cwd ? resolve(vitestRoot, options.stack.cwd) : dirname(userComposeFiles[0]!);
    const envFile = options.stack.envFile ? resolve(vitestRoot, options.stack.envFile) : undefined;

    const stateDir = privateDirectory(projectName);
    const overridePath = join(stateDir, "vitecompose.override.yaml");
    const target: ComposeTarget = {
      projectName,
      composeFiles: [...userComposeFiles, overridePath],
      cwd,
      envFile,
    };

    const store = createStackStateStore(stateDir);
    const holder = randomUUID();
    const scope = createScope();
    let owned: OwnedStack | undefined;
    let lockHeld = false;
    let heartbeat: NodeJS.Timeout | undefined;

    // Vitest does not run global teardown on a signal. Only synchronous work is certain to finish here:
    // ownership of a fresh stack moves to a detached process, and a lock is cleared by the next run's liveness check.
    const onSignal = (signal: NodeJS.Signals): void => {
      removeSignalHandlers();
      killOwnedChildren();
      if (owned) {
        log(`interrupted, tearing down Compose stack ${owned.target.projectName} in the background`);
        deleteProjectDetached(owned.target, owned.stateDir);
      }
      process.kill(process.pid, signal);
    };
    const removeSignalHandlers = (): void => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const teardown = async (): Promise<void> => {
      clearInterval(heartbeat);
      const errors: unknown[] = [];
      await scope.dispose().catch((error: unknown) => errors.push(error));
      if (lockHeld && !owned) {
        await store.releaseLock(holder).catch((error: unknown) => errors.push(error));
      }
      if (owned) {
        if (process.env.VITECOMPOSE_KEEP_ON_FAILURE === "1") {
          const state = await readStateIfReachable(store);
          if (state?.hadFailure || state?.unusable) {
            log(
              `kept stack ${owned.target.projectName} because a test failed. The next run removes it. Inspect with:\n` +
                `  docker compose -p ${owned.target.projectName} ps`
            );
            await store.releaseLock(holder).catch((error: unknown) => errors.push(error));
            removeSignalHandlers();
            if (errors.length > 0) {
              throw new AggregateError(errors, `vitecompose teardown failed: ${errors.map(String).join("; ")}`);
            }
            return;
          }
        }
        log(`tearing down Compose stack ${owned.target.projectName}`);
        const cleanupClient = createComposeClient(owned.target, { rootDir: vitestRoot });
        await cleanupClient
          .down({ volumes: true, removeOrphans: true, profiles: ["*"] })
          .catch((error: unknown) => errors.push(error));
        await rm(owned.stateDir, { recursive: true, force: true }).catch((error: unknown) => errors.push(error));
      }
      removeSignalHandlers();
      if (errors.length > 0) {
        throw new AggregateError(errors, `vitecompose teardown failed: ${errors.map(String).join("; ")}`);
      }
    };

    try {
      const deadline = Date.now() + lockWaitMs;
      let reusing = false;

      while (true) {
        const existing = await findExistingProject(projectName);
        if (!existing) {
          break;
        }

        const state = await readStateIfReachable(store);
        const decision = decideExistingStack({
          name: projectName,
          lifecycle: existing.lifecycle,
          wantReuse,
          lockLive: lockIsLive(state?.lock),
          unusableReason: state?.unusable,
        });

        if (decision.action === "refuse") {
          throw new Error(decision.message);
        }
        if (decision.action === "reuse") {
          log(`reusing Compose stack ${projectName}`);
          reusing = true;
          break;
        }
        if (decision.action === "replace") {
          log(`replacing Compose stack ${projectName} left over from an interrupted run`);
          const replaceClient = createComposeClient(
            { projectName, composeFiles: userComposeFiles, cwd, envFile },
            { rootDir: vitestRoot }
          );
          await replaceClient.down({ volumes: true, removeOrphans: true, profiles: ["*"] });
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Docker Compose stack "${projectName}" is in use by ${describeLock(state?.lock)}`);
        }
        await delay(LOCK_POLL_MS);
      }

      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const declaredServices = await listComposeServices(userComposeFiles, cwd, envFile);
      await writeFile(overridePath, buildOwnershipOverrideYaml(declaredServices, lifecycle), { mode: 0o600 });

      await store.initialize(MARKER, lifecycle);

      const lockDeadline = Date.now() + lockWaitMs;
      while (true) {
        const blocker = await store.acquireLock(
          { holder, hostname: hostname(), pid: process.pid, expiresAt: Date.now() + LOCK_TTL_MS },
          lockIsLive
        );
        if (!blocker) break;
        if (Date.now() >= lockDeadline) {
          throw new Error(`The Compose stack "${projectName}" is in use by ${describeLock(blocker)}`);
        }
        await delay(LOCK_POLL_MS);
      }
      lockHeld = true;
      await store.clearFailed();
      if (!reusing) {
        // Containers were created fresh or deleted externally, so recorded stage fingerprints and unusable flags are stale.
        await store.clearEnvironment();
        await store.clearUnusable();
      }

      heartbeat = setInterval(() => {
        store.renewLock(holder, Date.now() + LOCK_TTL_MS).catch((error: unknown) => {
          console.error(`[vitecompose] could not renew the run lock: ${String(error)}`);
        });
      }, HEARTBEAT_MS);
      heartbeat.unref();

      if (!wantReuse) {
        owned = { target, stateDir };
      }

      project.provide("vitecomposeTarget", target);
      project.provide("vitecomposeRoot", vitestRoot);
      project.provide("vitecomposeStateDir", stateDir);

      const compose = createComposeClient(target, {
        rootDir: vitestRoot,
        onEnvironmentDamaged: (reason) => store.markUnusable(reason),
      });

      if (options.environment) {
        await prepareEnvironment(options.environment, {
          vitestRoot,
          compose,
          target,
          userComposeFiles,
          store,
        });
      } else {
        const startedAt = Date.now();
        if (!reusing) {
          log(`starting Compose stack ${projectName}`);
        }
        await compose.up({
          services: options.stack.services,
          profiles: options.stack.profiles,
          build: options.stack.build || process.env.VITECOMPOSE_REBUILD === "1",
          forceRecreate: process.env.VITECOMPOSE_REBUILD === "1",
          wait: options.stack.wait ?? true,
        });
        log(`stack ${projectName} ready in ${formatDuration(Date.now() - startedAt)}`);
      }

      log(`inspect the stack with: docker compose -p ${projectName} ps`);

      if (options.setup) {
        await options.setup({
          compose,
          target,
          scope,
          provide: (key, value) => project.provide(key as never, value as never),
        });
      }
    } catch (error) {
      await teardown().catch((teardownError: unknown) => {
        console.error(`[vitecompose] cleanup after failed setup also failed: ${String(teardownError)}`);
      });
      throw error;
    }

    return teardown;
  };
