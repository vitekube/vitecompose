import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createStackStateStore } from "./state.ts";

describe("createStackStateStore", () => {
  it("persists locks, environment fingerprints, unusable and failure flags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vitecompose-state-"));
    try {
      const store = createStackStateStore(dir);
      expect(await store.read()).toBeNull();

      await store.initialize("vitecompose", "reuse");
      const lock = { holder: "h1", hostname: "box", pid: 123, expiresAt: 5_000 };
      expect(await store.acquireLock(lock, () => true)).toBeNull();
      expect(await store.acquireLock({ ...lock, holder: "h2" }, () => true)).toEqual(lock);

      await store.recordImage("api", "sha256:aaa");
      await store.recordStage("seed", "fp1");
      expect(await store.readEnvironment()).toEqual({ images: { api: "sha256:aaa" }, stages: { seed: "fp1" } });

      await store.markFailed();
      expect((await store.read())?.hadFailure).toBe(true);
      await store.clearFailed();
      expect((await store.read())?.hadFailure).toBeUndefined();

      await store.markUnusable("broken");
      expect((await store.read())?.unusable).toBe("broken");
      await store.clearUnusable();
      expect((await store.read())?.unusable).toBeUndefined();

      await store.releaseLock("h1");
      expect((await store.read())?.lock).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
