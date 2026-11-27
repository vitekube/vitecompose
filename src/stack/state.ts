import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ManagedLifecycle, RunLock } from "./lock.ts";

export type StackEnvironmentState = {
  images: Record<string, string>;
  stages: Record<string, string>;
};

export type StackState = {
  marker?: string;
  lifecycle?: ManagedLifecycle;
  lock?: RunLock;
  unusable?: string;
  hadFailure?: boolean;
  environment?: StackEnvironmentState;
};

export type StackStateStore = {
  readonly statePath: string;
  initialize: (marker: string, lifecycle?: ManagedLifecycle) => Promise<void>;
  read: () => Promise<StackState | null>;
  acquireLock: (lock: RunLock, isLive: (lock: RunLock | undefined) => boolean) => Promise<RunLock | null>;
  renewLock: (holder: string, expiresAt: number) => Promise<void>;
  releaseLock: (holder: string) => Promise<void>;
  markUnusable: (reason: string) => Promise<void>;
  clearUnusable: () => Promise<void>;
  markFailed: () => Promise<void>;
  clearFailed: () => Promise<void>;
  readEnvironment: () => Promise<StackEnvironmentState>;
  recordImage: (name: string, id: string) => Promise<void>;
  recordStage: (name: string, fingerprint: string | undefined) => Promise<void>;
  clearEnvironment: () => Promise<void>;
};

const emptyEnvironment = (): StackEnvironmentState => ({ images: {}, stages: {} });

/**
 * Persists lock, lifecycle, unusable flag and stage fingerprints atomically in a JSON file
 * under the project's private state directory.
 */
export const createStackStateStore = (stateDir: string): StackStateStore => {
  const statePath = join(stateDir, "state.json");

  const read = async (): Promise<StackState | null> => {
    try {
      const raw = await readFile(statePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as StackState) : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  };

  const writeAtomic = async (state: StackState): Promise<void> => {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const tmpPath = join(stateDir, `state.${randomUUID()}.tmp`);
    await writeFile(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    try {
      await rename(tmpPath, statePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  };

  const update = async (mutate: (state: StackState) => StackState): Promise<StackState> => {
    const current = (await read()) ?? {};
    const next = mutate(current);
    await writeAtomic(next);
    return next;
  };

  return {
    statePath,
    initialize: async (marker, lifecycle) => {
      await update((current) => ({
        ...current,
        marker: current.marker ?? marker,
        lifecycle: lifecycle ?? current.lifecycle,
        environment: current.environment ?? emptyEnvironment(),
      }));
    },
    read,
    acquireLock: async (lock, isLive) => {
      const current = (await read()) ?? {};
      if (current.lock && isLive(current.lock) && current.lock.holder !== lock.holder) {
        return current.lock;
      }
      await writeAtomic({ ...current, lock });
      return null;
    },
    renewLock: async (holder, expiresAt) => {
      await update((current) => {
        if (current.lock?.holder !== holder) return current;
        return { ...current, lock: { ...current.lock, expiresAt } };
      });
    },
    releaseLock: async (holder) => {
      await update((current) => {
        if (current.lock?.holder !== holder) return current;
        const { lock: _removed, ...rest } = current;
        return rest;
      });
    },
    markUnusable: async (reason) => {
      await update((current) => ({ ...current, unusable: current.unusable ?? reason }));
    },
    clearUnusable: async () => {
      await update((current) => {
        const { unusable: _removed, ...rest } = current;
        return rest;
      });
    },
    markFailed: async () => {
      await update((current) => ({ ...current, hadFailure: true }));
    },
    clearFailed: async () => {
      await update((current) => {
        const { hadFailure: _removed, ...rest } = current;
        return rest;
      });
    },
    readEnvironment: async () => {
      const state = await read();
      return {
        images: { ...state?.environment?.images },
        stages: { ...state?.environment?.stages },
      };
    },
    recordImage: async (name, id) => {
      await update((current) => {
        const environment = current.environment ?? emptyEnvironment();
        return {
          ...current,
          environment: {
            ...environment,
            images: { ...environment.images, [name]: id },
          },
        };
      });
    },
    recordStage: async (name, fingerprint) => {
      await update((current) => {
        const environment = current.environment ?? emptyEnvironment();
        const stages = { ...environment.stages };
        if (fingerprint === undefined) {
          delete stages[name];
        } else {
          stages[name] = fingerprint;
        }
        return { ...current, environment: { ...environment, stages } };
      });
    },
    clearEnvironment: async () => {
      await update((current) => ({ ...current, environment: emptyEnvironment() }));
    },
  };
};
