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
import { parsePoolSize, poolMemberNames, resolvePoolSize } from "../stack/pool.ts";
import { createStackStateStore, type StackState, type StackStateStore } from "../stack/state.ts";
import { buildEnvironmentImages, prepareEnvironment, type EnvironmentSpec } from "./environment.ts";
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
  /**
   * How many stacks to provision, one per Vitest worker, so test files can run in parallel. Defaults to 1, a single
   * stack named `name`. Above 1, the stacks are named `<name>-w1..wN` and Vitest's `maxWorkers` must be at most N.
   * The VITECOMPOSE_POOL environment variable overrides this.
   */
  pool?: number;
};

export type ComposeSetupContext = {
  compose: ComposeClient;
  target: ComposeTarget;
  /** Disposed at the end of the run, for long-lived per-run resources. */
  scope: Scope;
  /** Which pool stack this call sets up. `setup` runs once per stack. A single stack is `{ member: 1, size: 1 }`. */
  pool: { member: number; size: number };
  /**
   * Passes a JSON-serializable value to tests. Read it there with `injectStack`, which returns the value for the
   * worker's own stack. With a single stack, Vitest's `inject` reads it too.
   */
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- matches Vitest's own `provide`.
  provide: <K extends keyof ProvidedContext & string>(key: K, value: ProvidedContext[K]) => void;
};

export type ComposeGlobalSetupOptions = {
  stack: ManagedStackOptions;
  /** What the stack contains: images and ordered stages. Reruns do only the work whose inputs changed. */
  environment?: EnvironmentSpec;
  /** Runs on every run, after the environment is ready, once per pool stack. For per-run resources and `provide()` values. */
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

type PoolMember = {
  /** 0-based position in the pool. */
  index: number;
  projectName: string;
  stateDir: string;
  overridePath: string;
  target: ComposeTarget;
  store: StackStateStore;
  /** Prefixes environment logs with the member's name, so a pool's interleaved output stays readable. */
  log: (message: string) => void;
  reusing: boolean;
  lockHeld: boolean;
  /** A fresh stack this run created and must delete. */
  owned: boolean;
  /** Values the setup hook passed to `provide` for this member. Read in tests with `injectStack`. */
  provided: Record<string, unknown>;
};

const throwCollected = (errors: readonly unknown[], message: string): void => {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${message}: ${errors.map(String).join("; ")}`);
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

    const requestedPool = parsePoolSize(options.stack.pool, process.env.VITECOMPOSE_POOL);
    const pooled = requestedPool > 1;
    const poolSize = resolvePoolSize(requestedPool, project.config.maxWorkers);
    if (poolSize.error) {
      throw new Error(poolSize.error);
    }
    if (poolSize.notice) {
      log(poolSize.notice);
    }

    const rawFiles = Array.isArray(options.stack.composeFile)
      ? [...options.stack.composeFile]
      : [options.stack.composeFile];
    if (rawFiles.length === 0) {
      throw new Error("stack.composeFile must specify at least one Compose file");
    }
    const userComposeFiles = rawFiles.map((file) => resolve(vitestRoot, file));
    const cwd = options.stack.cwd ? resolve(vitestRoot, options.stack.cwd) : dirname(userComposeFiles[0]!);
    const envFile = options.stack.envFile ? resolve(vitestRoot, options.stack.envFile) : undefined;

    const members: PoolMember[] = poolMemberNames(projectName, poolSize.size, pooled).map((name, index) => {
      const stateDir = privateDirectory(name);
      const overridePath = join(stateDir, "vitecompose.override.yaml");
      return {
        index,
        projectName: name,
        stateDir,
        overridePath,
        target: { projectName: name, composeFiles: [...userComposeFiles, overridePath], cwd, envFile },
        store: createStackStateStore(stateDir),
        log: pooled ? (message) => log(`${name}: ${message}`) : log,
        reusing: false,
        lockHeld: false,
        owned: false,
        provided: {},
      };
    });

    const holder = randomUUID();
    const scope = createScope();
    let heartbeat: NodeJS.Timeout | undefined;

    // Vitest does not run global teardown on a signal. Only synchronous work is certain to finish here:
    // ownership of a fresh stack moves to a detached process, and a lock is cleared by the next run's liveness check.
    const onSignal = (signal: NodeJS.Signals): void => {
      removeSignalHandlers();
      killOwnedChildren();
      for (const member of members.filter((candidate) => candidate.owned)) {
        log(`interrupted, tearing down Compose stack ${member.projectName} in the background`);
        deleteProjectDetached(member.target, member.stateDir);
      }
      process.kill(process.pid, signal);
    };
    const removeSignalHandlers = (): void => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const teardownMember = async (member: PoolMember): Promise<unknown[]> => {
      const errors: unknown[] = [];
      if (member.lockHeld && !member.owned) {
        await member.store.releaseLock(holder).catch((error: unknown) => errors.push(error));
      }
      if (!member.owned) {
        return errors;
      }
      if (process.env.VITECOMPOSE_KEEP_ON_FAILURE === "1") {
        const state = await readStateIfReachable(member.store);
        if (state?.hadFailure || state?.unusable) {
          log(
            `kept stack ${member.projectName} because a test failed. The next run removes it. Inspect with:\n` +
              `  docker compose -p ${member.projectName} ps`
          );
          await member.store.releaseLock(holder).catch((error: unknown) => errors.push(error));
          return errors;
        }
      }
      log(`tearing down Compose stack ${member.projectName}`);
      const cleanupClient = createComposeClient(member.target, { rootDir: vitestRoot });
      await cleanupClient
        .down({ volumes: true, removeOrphans: true, profiles: ["*"] })
        .catch((error: unknown) => errors.push(error));
      await rm(member.stateDir, { recursive: true, force: true }).catch((error: unknown) => errors.push(error));
      return errors;
    };

    const teardown = async (): Promise<void> => {
      clearInterval(heartbeat);
      const errors: unknown[] = [];
      await scope.dispose().catch((error: unknown) => errors.push(error));
      // Together, because each member's `down` waits on Docker independently.
      errors.push(...(await Promise.all(members.map(teardownMember))).flat());
      removeSignalHandlers();
      if (errors.length > 0) {
        throw new AggregateError(errors, `vitecompose teardown failed: ${errors.map(String).join("; ")}`);
      }
    };

    /** Decides what to do about an existing stack of this name, then takes its lock. */
    const claimMember = async (member: PoolMember): Promise<void> => {
      const { projectName: name, store } = member;
      const deadline = Date.now() + lockWaitMs;

      while (true) {
        const existing = await findExistingProject(name);
        if (!existing) {
          break;
        }

        const state = await readStateIfReachable(store);
        const decision = decideExistingStack({
          name,
          lifecycle: existing.lifecycle,
          wantReuse,
          lockLive: lockIsLive(state?.lock),
          unusableReason: state?.unusable,
        });

        if (decision.action === "refuse") {
          throw new Error(decision.message);
        }
        if (decision.action === "reuse") {
          log(`reusing Compose stack ${name}`);
          member.reusing = true;
          break;
        }
        if (decision.action === "replace") {
          log(`replacing Compose stack ${name} left over from an interrupted run`);
          const replaceClient = createComposeClient(
            { projectName: name, composeFiles: userComposeFiles, cwd, envFile },
            { rootDir: vitestRoot }
          );
          await replaceClient.down({ volumes: true, removeOrphans: true, profiles: ["*"] });
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Docker Compose stack "${name}" is in use by ${describeLock(state?.lock)}`);
        }
        await delay(LOCK_POLL_MS);
      }

      await mkdir(member.stateDir, { recursive: true, mode: 0o700 });
      const declaredServices = await listComposeServices(userComposeFiles, cwd, envFile);
      await writeFile(member.overridePath, buildOwnershipOverrideYaml(declaredServices, lifecycle), { mode: 0o600 });

      await store.initialize(MARKER, lifecycle);

      const lockDeadline = Date.now() + lockWaitMs;
      while (true) {
        const blocker = await store.acquireLock(
          { holder, hostname: hostname(), pid: process.pid, expiresAt: Date.now() + LOCK_TTL_MS },
          lockIsLive
        );
        if (!blocker) break;
        if (Date.now() >= lockDeadline) {
          throw new Error(`The Compose stack "${name}" is in use by ${describeLock(blocker)}`);
        }
        await delay(LOCK_POLL_MS);
      }
      member.lockHeld = true;
      await store.clearFailed();
      if (!member.reusing) {
        // Containers were created fresh or deleted externally, so recorded stage fingerprints and unusable flags are stale.
        await store.clearEnvironment();
        await store.clearUnusable();
      }

      if (!wantReuse) {
        member.owned = true;
      }
    };

    const provisionMember = async (member: PoolMember, imageIds: Record<string, string> | undefined) => {
      const { projectName: name, target, store } = member;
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
          imageIds,
          log: member.log,
        });
      } else {
        const startedAt = Date.now();
        if (!member.reusing) {
          log(`starting Compose stack ${name}`);
        }
        await compose.up({
          services: options.stack.services,
          profiles: options.stack.profiles,
          build: options.stack.build || process.env.VITECOMPOSE_REBUILD === "1",
          forceRecreate: process.env.VITECOMPOSE_REBUILD === "1",
          wait: options.stack.wait ?? true,
        });
        log(`stack ${name} ready in ${formatDuration(Date.now() - startedAt)}`);
      }

      log(`inspect the stack with: docker compose -p ${name} ps`);

      if (options.setup) {
        await options.setup({
          compose,
          target,
          scope,
          pool: { member: member.index + 1, size: members.length },
          provide: (key, value) => {
            if (pooled) {
              member.provided[key] = value;
            } else {
              project.provide(key as never, value as never);
            }
          },
        });
      }
    };

    try {
      // Started before claiming, so each lock is renewed from the moment it is taken, even while later
      // members wait for their locks or replace leftover stacks.
      heartbeat = setInterval(() => {
        for (const member of members.filter((candidate) => candidate.lockHeld)) {
          member.store.renewLock(holder, Date.now() + LOCK_TTL_MS).catch((error: unknown) => {
            console.error(`[vitecompose] could not renew the run lock of ${member.projectName}: ${String(error)}`);
          });
        }
      }, HEARTBEAT_MS);
      heartbeat.unref();

      // In order, one at a time: two runs that want the same pool then queue on the first member,
      // instead of each holding part of the pool and waiting on the other.
      for (const member of members) {
        await claimMember(member);
      }

      project.provide("vitecomposeRoot", vitestRoot);

      // Images are shared by every member, so a pool builds them once instead of racing to tag the same image.
      const imageIds =
        pooled && options.environment ? await buildEnvironmentImages(options.environment, vitestRoot) : undefined;

      // Settled rather than raced, so teardown never runs while another member is still starting.
      const results = await Promise.allSettled(members.map((member) => provisionMember(member, imageIds)));
      throwCollected(
        results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
        "vitecompose could not provision the stack pool"
      );

      if (pooled) {
        project.provide(
          "vitecomposePool",
          members.map(({ target, stateDir, provided }) => ({ target, stateDir, provided }))
        );
      } else {
        const [single] = members;
        project.provide("vitecomposeTarget", single!.target);
        project.provide("vitecomposeStateDir", single!.stateDir);
      }
    } catch (error) {
      await teardown().catch((teardownError: unknown) => {
        console.error(`[vitecompose] cleanup after failed setup also failed: ${String(teardownError)}`);
      });
      throw error;
    }

    return teardown;
  };
