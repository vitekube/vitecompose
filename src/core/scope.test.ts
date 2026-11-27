import { describe, expect, it } from "vitest";

import { createScope, DisposalError, withScope } from "./scope.ts";

describe("createScope", () => {
  it("runs deferred cleanups in reverse order and is idempotent", async () => {
    const order: string[] = [];
    const scope = createScope();
    scope.defer(() => order.push("first"));
    scope.defer(() => order.push("second"));
    await scope.dispose();
    await scope.dispose();
    expect(order).toEqual(["second", "first"]);
  });

  it("runs all remaining cleanups even when one throws", async () => {
    const ran: string[] = [];
    const scope = createScope();
    scope.defer(() => ran.push("first"));
    scope.defer(
      () => {
        throw new Error("boom");
      },
      { label: "failing" }
    );
    scope.defer(() => ran.push("third"));

    await expect(scope.dispose()).rejects.toThrow(DisposalError);
    expect(ran).toEqual(["third", "first"]);
  });

  it("preserves primary error in withScope", async () => {
    await expect(
      withScope(async (scope) => {
        scope.defer(() => {
          throw new Error("cleanup failed");
        });
        throw new Error("primary failure");
      })
    ).rejects.toThrow("primary failure");
  });
});
