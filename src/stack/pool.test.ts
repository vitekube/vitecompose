import { describe, expect, test } from "vitest";

import { parsePoolSize, poolMemberIndex, poolMemberNames, resolvePoolSize } from "./pool.ts";

describe("parsePoolSize", () => {
  test("defaults to a single stack", () => {
    expect(parsePoolSize(undefined, undefined)).toBe(1);
  });

  test("uses the option, and VITECOMPOSE_POOL over it", () => {
    expect(parsePoolSize(3, undefined)).toBe(3);
    expect(parsePoolSize(3, "2")).toBe(2);
    expect(parsePoolSize(3, "  ")).toBe(3);
  });

  test("rejects anything but a positive integer", () => {
    expect(() => parsePoolSize(0, undefined)).toThrow(/stack.pool/);
    expect(() => parsePoolSize(1.5, undefined)).toThrow(/stack.pool/);
    expect(() => parsePoolSize(undefined, "0")).toThrow(/VITECOMPOSE_POOL/);
    expect(() => parsePoolSize(undefined, "two")).toThrow(/VITECOMPOSE_POOL/);
  });
});

describe("resolvePoolSize", () => {
  test("a pool of 1 ignores maxWorkers, as a single stack always has", () => {
    expect(resolvePoolSize(1, 8)).toEqual({ size: 1 });
  });

  test("matches the pool to maxWorkers", () => {
    expect(resolvePoolSize(4, 4)).toEqual({ size: 4 });
  });

  test("refuses more workers than stacks, since a worker would have no stack", () => {
    expect(resolvePoolSize(2, 8).error).toMatch(/maxWorkers: 2/);
  });

  test("provisions only as many stacks as workers can use", () => {
    const resolution = resolvePoolSize(4, 1);
    expect(resolution.size).toBe(1);
    expect(resolution.error).toBeUndefined();
    expect(resolution.notice).toMatch(/only 1 stack/);
  });
});

describe("poolMemberNames", () => {
  test("a single stack keeps its plain name", () => {
    expect(poolMemberNames("app", 1, false)).toEqual(["app"]);
  });

  test("pool members are numbered from 1", () => {
    expect(poolMemberNames("app", 3, true)).toEqual(["app-w1", "app-w2", "app-w3"]);
  });

  test("a pool limited to one worker still uses the member name, so its stack is reused", () => {
    expect(poolMemberNames("app", 1, true)).toEqual(["app-w1"]);
  });
});

describe("poolMemberIndex", () => {
  test("maps Vitest's 1-based pool ID to a member", () => {
    expect(poolMemberIndex("1", 2)).toBe(0);
    expect(poolMemberIndex("2", 2)).toBe(1);
  });

  test("a worker outside the pool gets a clear error", () => {
    expect(() => poolMemberIndex("3", 2)).toThrow(/worker 3 has no Compose stack/);
  });

  test("a missing pool ID is reported", () => {
    expect(() => poolMemberIndex(undefined, 2)).toThrow(/VITEST_POOL_ID/);
  });
});
