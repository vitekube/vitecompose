import { describe, expect, it } from "vitest";

import { decideExistingStack, isLockLive } from "./lock.ts";

describe("isLockLive", () => {
  it("treats expired locks and dead local processes as stale", () => {
    const env = { now: 1_000, hostname: "host-a", isProcessAlive: (pid: number) => pid === 42 };
    expect(isLockLive(undefined, env)).toBe(false);
    expect(isLockLive({ holder: "1", hostname: "host-a", pid: 42, expiresAt: 1_000 }, env)).toBe(false);
    expect(isLockLive({ holder: "1", hostname: "host-a", pid: 99, expiresAt: 2_000 }, env)).toBe(false);
    expect(isLockLive({ holder: "1", hostname: "host-a", pid: 42, expiresAt: 2_000 }, env)).toBe(true);
    expect(isLockLive({ holder: "1", hostname: "host-b", pid: 99, expiresAt: 2_000 }, env)).toBe(true);
  });
});

describe("decideExistingStack", () => {
  it("refuses foreign projects and kept projects requested as fresh", () => {
    expect(
      decideExistingStack({
        name: "app",
        lifecycle: undefined,
        wantReuse: true,
        lockLive: false,
        unusableReason: undefined,
      })
    ).toMatchObject({ action: "refuse" });

    expect(
      decideExistingStack({
        name: "app",
        lifecycle: "reuse",
        wantReuse: false,
        lockLive: false,
        unusableReason: undefined,
      })
    ).toMatchObject({ action: "refuse" });

    expect(
      decideExistingStack({
        name: "app",
        lifecycle: "reuse",
        wantReuse: true,
        lockLive: false,
        unusableReason: "damaged",
      })
    ).toMatchObject({ action: "refuse" });
  });

  it("handles busy, replace and reuse transitions", () => {
    expect(
      decideExistingStack({
        name: "app",
        lifecycle: "reuse",
        wantReuse: true,
        lockLive: true,
        unusableReason: undefined,
      })
    ).toEqual({ action: "busy" });

    expect(
      decideExistingStack({
        name: "app",
        lifecycle: "fresh",
        wantReuse: false,
        lockLive: false,
        unusableReason: undefined,
      })
    ).toEqual({ action: "replace" });

    expect(
      decideExistingStack({
        name: "app",
        lifecycle: "reuse",
        wantReuse: true,
        lockLive: false,
        unusableReason: undefined,
      })
    ).toEqual({ action: "reuse" });
  });
});
