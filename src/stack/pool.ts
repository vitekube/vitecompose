/**
 * A pool gives each Vitest worker its own Compose stack, so test files can run in parallel.
 * Pool members are named `<name>-w1..wN`. A pool of 1 is the plain single stack, named `<name>`.
 */

export type PoolSizeResolution = {
  /** How many members to provision. */
  size: number;
  /** Set when the run cannot start, for example because a worker would have no stack. */
  error?: string;
  /** Set when fewer members are provisioned than requested. */
  notice?: string;
};

/** Reads the requested size from `VITECOMPOSE_POOL` or the option. Rejects anything but a positive integer. */
export const parsePoolSize = (option: number | undefined, envValue: string | undefined): number => {
  const raw = envValue?.trim();
  if (raw) {
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
      throw new Error(`VITECOMPOSE_POOL must be a positive integer, got "${envValue}"`);
    }
    return Number(raw);
  }
  if (option === undefined) return 1;
  if (!Number.isInteger(option) || option < 1) {
    throw new Error(`stack.pool must be a positive integer, got ${String(option)}`);
  }
  return option;
};

/**
 * Vitest numbers its workers 1..maxWorkers (`VITEST_POOL_ID`), so more members than workers would never be used,
 * and fewer would leave a worker without a stack.
 */
export const resolvePoolSize = (requested: number, maxWorkers: number): PoolSizeResolution => {
  if (requested <= 1) {
    return { size: 1 };
  }
  if (maxWorkers > requested) {
    return {
      size: requested,
      error:
        `stack.pool is ${requested}, but Vitest may run ${maxWorkers} workers at once, and each needs its own stack. ` +
        `Set \`maxWorkers: ${requested}\` in the Vitest config (or pass --maxWorkers=${requested}), or raise the pool size.`,
    };
  }
  if (maxWorkers < requested) {
    return {
      size: Math.max(1, maxWorkers),
      notice: `stack.pool is ${requested}, but Vitest runs at most ${maxWorkers} worker(s), so only ${Math.max(1, maxWorkers)} stack(s) are provisioned`,
    };
  }
  return { size: requested };
};

/** Pool member project names. A single stack keeps the plain name, so existing users see no change. */
export const poolMemberNames = (projectName: string, size: number, pooled: boolean): string[] =>
  pooled ? Array.from({ length: size }, (_, index) => `${projectName}-w${index + 1}`) : [projectName];

/** Which member a worker uses. Vitest's pool IDs are unique among the workers running at the same time. */
export const poolMemberIndex = (poolIdEnv: string | undefined, size: number): number => {
  const poolId = Number(poolIdEnv);
  if (!Number.isInteger(poolId) || poolId < 1) {
    throw new Error(
      `vitecompose could not tell which pool stack this worker uses: VITEST_POOL_ID is "${String(poolIdEnv)}"`
    );
  }
  if (poolId > size) {
    throw new Error(
      `Vitest worker ${poolId} has no Compose stack: the pool has ${size}. Set \`maxWorkers\` to at most ${size}.`
    );
  }
  return poolId - 1;
};
